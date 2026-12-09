import { DurableObject } from 'cloudflare:workers';
import { sha256Hex } from '@daily-reader/contract';
import type { ClientOpEnvelope, WritebackAckRequest } from '@daily-reader/contract';
import { PARSER_VERSION, parseVaultMarkdown } from '@daily-reader/parser';
import { Store } from './storage.ts';
import { AccountAuth } from './auth.ts';
import { UserState } from './userState.ts';
import { Writeback } from './writeback.ts';
import { PushSchedule } from './deliveries.ts';
import { StudyCatalog } from './studyCatalog.ts';
import { ReviewCommands } from './reviewCommands.ts';
import type { InternalReviewCommand } from './reviewCommands.ts';
import { GitHubSync } from '../sync/githubSync.ts';
import { evidenceFor, finishProjection, graphIndex, metaProjection, projectDocument, projectGraphPage, setProjection } from '../sync/projection.ts';
import { ApiError, cutoffFor, errorResponse, fromBase64url, iso, json, randomToken, remoteSeedAllowed, shanghaiDate, ulid } from '../core.ts';
import type { AckTicket, Claims, Env, Scope } from '../core.ts';
import type { PushSubscription } from '../push/webPush.ts';

type Issued = ReturnType<AccountAuth['bootstrap']>;
type InternalCommand =
  | { action: 'bootstrap'; name: string; hash: string; recover?: boolean }
  | { action: 'pair.start'; name: string; scope: Scope; codeHash: string; pollHash: string }
  | { action: 'pair.approve'; claim: Claims; codeHash: string; scope: Scope }
  | { action: 'pair.poll'; pairId: string; pollHash: string }
  | { action: 'authorize' | 'devices' | 'logout' | 'export' | 'calendar.rotate'; claim: Claims }
  | { action: 'revoke'; claim: Claims; id: string }
  | { action: 'sync'; claim: Claims; since: number; limit: number; epoch?: number }
  | { action: 'ops'; claim: Claims; ops: ClientOpEnvelope[] }
  | { action: 'lease'; claim: Claims; writerEpoch: number; maxJobs: number }
  | { action: 'ack'; claim: Claims; ack: WritebackAckRequest }
  | { action: 'digest' | 'push.open'; claim: Claims; id: string }
  | { action: 'push.subscribe'; claim: Claims; subscription: PushSubscription }
  | { action: 'push.unsubscribe'; claim: Claims; id: string }
  | { action: 'push.ack'; ticket: AckTicket }
  | { action: 'calendar.verify'; hash: string }
  | { action: 'webhook'; delivery: string }
  | { action: 'tick'; time: number }
  | { action: 'seed'; files: Array<{ path: string; bytes: string }>; finish: boolean; remote: boolean;
      sourceCommit?: string; expectedCount?: number }
  | { action: 'health' }
  | InternalReviewCommand;

export type { InternalCommand, Issued };

export class ReaderAccountDO extends DurableObject<Env> {
  #store: Store;
  #auth: AccountAuth;
  #state: UserState;
  #writeback: Writeback;
  #schedule: PushSchedule;
  #sync: GitHubSync;
  #catalog: StudyCatalog;
  #review: ReviewCommands;
  #seeding = false;
  #seedIndex?: Awaited<ReturnType<typeof graphIndex>>;

  private get seedOwnsProjection() {
    const phase = this.#store.meta('seed_phase');
    return this.#seeding || ((phase === 'loading' || phase === 'graph') &&
      this.#store.meta('seed_mode') === 'remote' && remoteSeedAllowed(this.env));
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new Store(ctx.storage);
    this.#auth = new AccountAuth(this.#store);
    this.#writeback = new Writeback(this.#store, env);
    this.#state = new UserState(this.#store, this.#writeback);
    this.#schedule = new PushSchedule(this.#store, env);
    this.#catalog = new StudyCatalog(this.#store, env.DB);
    this.#review = new ReviewCommands(this.#store, this.#catalog);
    this.#sync = new GitHubSync(this.#store, env, undefined, () => this.#catalog.invalidate());
    ctx.blockConcurrencyWhile(async () => { this.#store.install(); });
  }

  private canBackfill = () => !this.seedOwnsProjection && !this.#sync.busy;

  private async arm() {
    const due = [this.#schedule.next(), this.env.GITHUB_PAT && !this.seedOwnsProjection ? this.#sync.next() : null,
      this.canBackfill() ? this.#catalog.next() : null,
      this.#store.one<{ next: number | null }>("SELECT MIN(lease_expires_at) AS next FROM writeback_jobs WHERE status='leased'")?.next ?? null]
      .filter((value): value is number => value !== null);
    if (!due.length) return;
    const at = Math.max(Date.now() + 10, Math.min(...due));
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || at < alarm) await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    const now = Date.now();
    // Finish short notification tasks first. Sync uses bounded checkpoints between alarms.
    this.#store.transaction(() => this.#writeback.visibleRecovery(now));
    try {
      await this.#schedule.deliver(now);
      if (!this.seedOwnsProjection && !this.#catalog.busy) await this.#sync.run(now,
        (docId, commit, evidence) => this.#writeback.verifyRemote(docId, commit, evidence.blobSha, evidence.block, now),
        (docId, commit, blob, bytes) => this.#writeback.verifyRemoteDeletes(docId, commit, blob, bytes, now));
      const due = this.#catalog.next();
      if (due !== null && due <= now) {
        try { await this.#catalog.run(now, this.canBackfill); }
        catch { this.#store.set('study_catalog_last_failure', iso(now)); }
      }
    } finally { await this.arm(); }
  }

  private async tick(now: number) {
    this.#state.prune(now);
    this.#catalog.wake(Date.now());
    const day = shanghaiDate(now);
    const cutoff = cutoffFor(day);
    const night = Date.parse(day + 'T18:00:00.000Z') - 86_400_000; // local 02:00
    const shouldReconcile = now >= cutoff - 300_000 && now < cutoff ||
      now >= night && now < night + 300_000;
    const seedHandoff = this.#store.meta('seed_mode') === 'remote' &&
      !this.#store.meta('seed_git_handoff') && !this.seedOwnsProjection;
    const transcriptPolicyRollout = !this.#store.meta('transcript_policy_wake') && !this.seedOwnsProjection;
    if (this.env.GITHUB_PAT && (shouldReconcile || seedHandoff || transcriptPolicyRollout)) {
      this.#sync.wake(now);
      if (seedHandoff) this.#store.set('seed_git_handoff', '1');
      if (transcriptPolicyRollout) this.#store.set('transcript_policy_wake', '1');
    }
    await this.arm();
    await this.#schedule.capture(now);
    await this.#schedule.deliver(now);
    await this.arm();
    return this.#store.one<{ state: string; digest_id: string | null }>(
      'SELECT state,digest_id FROM push_slots WHERE local_date=?', day) ?? null;
  }

  private async seed(batch: Extract<InternalCommand, { action: 'seed' }>) {
    const { files, finish, remote, expectedCount } = batch;
    const mode = remote ? 'remote' : 'local';
    if (remote ? !remoteSeedAllowed(this.env) : !this.env.LOCAL_SEED_KEY || !!this.env.GITHUB_PAT) {
      throw new ApiError(403, 'FORBIDDEN_SCOPE', 'Seed is unavailable');
    }
    if (this.#seeding || this.#sync.busy || this.#catalog.busy) {
      throw new ApiError(503, 'PROJECTION_NOT_READY', 'Another projection operation is in progress');
    }
    const commit = batch.sourceCommit ?? '0000000000000000000000000000000000000000';
    const now = Date.now();
    this.#seeding = true;
    try {
      const meta = await metaProjection(this.env.DB);
      let phase: string | undefined = this.#store.meta('seed_phase');
      const storedCommit = this.#store.meta('seed_commit');
      const storedMode = this.#store.meta('seed_mode');
      const total = () => this.#store.one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM doc_registry WHERE repo_id=? AND status='active' AND last_content_rev IS NOT NULL",
        this.env.REPO_ID)?.count ?? 0;
      if (remote && phase && (storedMode !== mode || storedCommit !== commit ||
          this.#store.num('seed_expected_count') !== expectedCount)) {
        throw new ApiError(409, 'REV_CONFLICT', 'Seed has a different pinned snapshot');
      }
      if (remote && phase === 'complete' && meta.full_manifest_verified === '1') {
        return { seeded: 0, total: total(), ready: true, finalizing: false };
      }
      if (remote && meta.completed_commit_sha && !(phase === 'graph' && meta.completed_commit_sha === commit)) {
        throw new ApiError(409, 'REV_CONFLICT', 'Remote seed is restricted to the first projection');
      }
      if (!remote && phase === 'complete') {
        this.#catalog.invalidate();
        phase = undefined;
        await setProjection(this.env.DB, { full_manifest_verified: '0' });
      }
      if (!phase) {
        this.#catalog.invalidate();
        this.#store.transaction(() => {
          this.#store.set('seed_phase', 'loading');
          this.#store.set('seed_mode', mode);
          this.#store.set('seed_commit', commit);
          this.#store.set('seed_graph_after', '');
          if (expectedCount !== undefined) this.#store.set('seed_expected_count', expectedCount);
        });
        phase = 'loading';
      }
      if (storedMode && storedMode !== mode) throw new ApiError(409, 'REV_CONFLICT', 'A different seed mode is in use');

      let seeded = 0;
      if (phase === 'loading') {
        const seen = new Set<string>();
        const docs = await Promise.all(files.map(async file => {
          if (seen.has(file.path)) throw new ApiError(400, 'INVALID_REQUEST', 'Duplicate seed path');
          seen.add(file.path);
          try {
            const bytes = fromBase64url(file.bytes);
            const doc = bytes.byteLength <= 512_000 && await parseVaultMarkdown(file.path, bytes);
            if (doc) return doc;
          } catch { /* Invalid input never enters the projection. */ }
          throw new ApiError(400, 'INVALID_REQUEST', 'Invalid seed document or encoding');
        }));
        for (const doc of docs) {
          const existing = this.#store.one<{ doc_id: string; last_blob_sha: string | null }>(
            "SELECT doc_id,last_blob_sha FROM doc_registry WHERE repo_id=? AND active_path=? AND status='active'",
            this.env.REPO_ID, doc.repoPath);
          if (remote && existing?.last_blob_sha && existing.last_blob_sha !== doc.gitBlobSha) {
            throw new ApiError(409, 'REV_CONFLICT', 'Seed path changed within the pinned snapshot');
          }
          const id = existing?.doc_id ?? ulid(now);
          if (!existing) this.#store.run(
            "INSERT INTO doc_registry(doc_id,repo_id,active_path,status,last_blob_sha,path_version,created_at,updated_at) VALUES (?,?,?,'active',?,1,?,?)",
            id, this.env.REPO_ID, doc.repoPath, doc.gitBlobSha, iso(now), iso(now));
          await projectDocument(this.env.DB, id, doc, commit, true, now);
          this.#sync.recordRevision(id, doc, now);
          seeded++;
        }
        if (!finish) return { seeded, total: total(), ready: false, finalizing: false };
        if (remote && total() !== expectedCount) {
          throw new ApiError(409, 'REV_CONFLICT', 'Imported file count does not match pinned snapshot');
        }
        this.#store.set('seed_phase', 'graph');
      }

      this.#seedIndex ??= await graphIndex(this.env.DB);
      let after = this.#store.meta('seed_graph_after') ?? '';
      for (let page = 0; page < 4; page++) {
        const next = await projectGraphPage(this.env.DB, this.#seedIndex, after, 32);
        if (next) {
          after = next;
          this.#store.set('seed_graph_after', after);
          continue;
        }
        await finishProjection(this.env.DB, commit, now, { ready: false, floor: 0 });
        await setProjection(this.env.DB, { parser_version: PARSER_VERSION, full_manifest_verified: '1' });
        this.#store.transaction(() => {
          this.#store.set('seed_phase', 'complete');
          if (remote) this.#store.set('sync_committed_once', '1');
        });
        this.#seedIndex = undefined;
        if (this.env.GITHUB_PAT) this.#sync.wake(now);
        return { seeded, total: total(), ready: true, finalizing: false };
      }
      return { seeded, total: total(), ready: false, finalizing: true };
    } finally {
      this.#seeding = false;
      await this.arm();
    }
  }

  async fetch(request: Request) {
    const requestId = request.headers.get('X-Request-Id') ?? crypto.randomUUID();
    const now = Date.now();
    try {
      const p = await request.json() as InternalCommand;
      const scope: Scope = p.action === 'lease' || p.action === 'ack' ? 'agent_writeback' :
        p.action === 'review' && (p.command.action === 'kindle.import' || p.command.action === 'kindle.status' || p.command.action === 'obsidian.flashcards.import')
          ? 'agent_kindle' : 'user_session';
      const auth = 'claim' in p ? this.#auth.device(p.claim, scope, now) : null;
      switch (p.action) {
        case 'bootstrap': return json(this.#auth.bootstrap(p.name, p.hash, now, p.recover === true));
        case 'pair.start': {
          const result = this.#auth.start(p.name, p.scope, p.codeHash, p.pollHash, now);
          if (!result) throw new ApiError(429, 'RATE_LIMITED', 'Too many pairing challenges');
          return json(result);
        }
        case 'pair.approve': return json(this.#auth.approve(p.claim, p.codeHash, p.scope, now));
        case 'pair.poll': return json(this.#auth.poll(p.pairId, p.pollHash, now));
        case 'authorize': return json({ ok: true });
        case 'devices': return json({ devices: this.#auth.list() });
        case 'logout': this.#auth.revoke(auth!.id, now); return json({ ok: true });
        case 'revoke': this.#auth.revoke(p.id, now); return json({ ok: true });
        case 'export': return json(this.#state.snapshot(), 200, { 'Content-Disposition': 'attachment; filename="daily-reader.json"' });
        case 'review': {
          const action = p.command.action;
          if (action === 'review.summary' || action === 'review.queue' || action === 'review.rate') {
            try { await this.#catalog.run(now, this.canBackfill); }
            catch { throw new ApiError(503, 'PROJECTION_NOT_READY', 'Study card index is temporarily unavailable'); }
            finally { await this.arm(); }
          }
          const authorize = () => this.#auth.device(p.claim, scope, Date.now());
          authorize();
          return json(await this.#review.run(p.command, auth!.id, now, authorize));
        }
        case 'sync': return json(this.#state.sync(p.since, p.limit, p.epoch));
        case 'ops': return json(await this.#state.ops(auth!.id, p.ops, now));
        case 'lease': {
          const result = this.#writeback.lease(auth!.id, auth!.writer_epoch, p.writerEpoch, p.maxJobs, now);
          await this.arm();
          return json(result);
        }
        case 'ack': {
          const result = await this.#writeback.ack(auth!.id, p.ack, now);
          if (result.status === 'applied_local') {
            const job = this.#writeback.job(result.jobId)!;
            if (job.op_type === 'delete') {
              if (this.env.GITHUB_PAT) {
                this.#sync.wake(now);
                await this.arm();
              }
              return json(result);
            }
            const evidence = await evidenceFor(this.env.DB, job.doc_id);
            const current = await this.env.DB.prepare("SELECT d.git_blob_sha,m.value AS ready FROM documents d JOIN projection_meta m ON m.key='full_manifest_verified' WHERE d.doc_id=? AND d.deleted_at IS NULL")
              .bind(job.doc_id).first<{ git_blob_sha: string; ready: string }>();
            if (evidence && current?.ready === '1' && evidence.blobSha === current.git_blob_sha) {
              this.#store.transaction(() => this.#writeback.verifyRemote(job.doc_id, evidence.commitSha, evidence.blobSha,
                evidence.block, now));
              result.status = this.#writeback.job(job.job_id)!.status;
            }
          }
          return json(result);
        }
        case 'push.subscribe': return json(this.#schedule.subscribe(auth!.id, p.subscription));
        case 'push.unsubscribe': this.#schedule.unsubscribe(auth!.id, p.id); return json({ ok: true });
        case 'push.ack': this.#schedule.acknowledge(p.ticket, now); return json({ ok: true });
        case 'push.open': this.#schedule.open(p.id, now); return json({ ok: true });
        case 'digest': return json(this.#schedule.digest(p.id, now));
        case 'calendar.rotate': {
          const token = randomToken();
          this.#store.set('ics_token_hash', await sha256Hex(token));
          return json({ token });
        }
        case 'calendar.verify': return json({ valid: this.#store.meta('ics_token_hash') === p.hash });
        case 'webhook': {
          const accepted = this.#sync.wake(now, p.delivery);
          await this.arm();
          return json({ accepted }, 202);
        }
        case 'tick': return json({ ok: true, slot: await this.tick(p.time) });
        case 'seed': return json(await this.seed(p));
        case 'health': return json({ ok: true, writebackEnabled: this.#writeback.enabled,
          syncFailures: this.#store.num('sync_failures'), now: iso(now) });
        default: throw new ApiError(400, 'INVALID_REQUEST', 'Unknown action');
      }
    } catch (error) { return errorResponse(error, requestId); }
  }
}
