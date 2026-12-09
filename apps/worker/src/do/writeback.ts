import { findOrphanManagedLines, formatManagedLine, inspectManagedBlock, isSafeVaultRepoPath, managedLineMarkerId, sha256Hex,
  WRITEBACK_INTENT_DIVERGED, WRITEBACK_INTENT_NOT_APPLIED } from '@daily-reader/contract';
import type { WritebackAckRequest, WritebackAckResponse, WritebackLeaseResponse, WritebackStatus, WritebackSummary } from '@daily-reader/contract';
import { classifyPath } from '@daily-reader/parser';
import type { RemoteBlock } from '@daily-reader/parser';
import { ApiError, hex, iso, randomToken, REPO_REF, stableJSON, ulid } from '../core.ts';
import type { Env } from '../core.ts';
import type { Store } from './storage.ts';

export interface Job extends Record<string, SqlStorageValue> {
  job_id: string; annotation_id: string; doc_id: string; target_rev: number;
  op_type: 'insert' | 'update' | 'delete'; op_version: number;
  expected_content_hash: string | null; desired_line_text: string | null; desired_content_hash: string | null;
  status: WritebackStatus; writer_epoch: number | null; lease_token: string | null; lease_expires_at: number | null;
  lease_device_id: string | null; lease_path_version: number | null; attempts: number; next_retry_at: number | null;
  blocked_reason: string | null; local_evidence_json: string | null; remote_evidence_json: string | null;
  conflict_local_line: string | null; conflict_byte_hash: string | null; conflict_version: number;
  ack_hash: string | null; created_at: string; updated_at: string;
}
export interface LineData { line: string; hash: string }

export async function desiredLine(id: string, stamp: number, note: string, exact: string | null): Promise<LineData> {
  const bjt = iso(stamp + 28_800_000).slice(0, 16).replace('T', ' ');
  const line = formatManagedLine({ id, timestampBjt: bjt, quote: exact, noteText: note });
  return { line, hash: await sha256Hex(line) };
}

export class Writeback {
  #store: Store;
  #env: Env;
  constructor(store: Store, env: Env) { this.#store = store; this.#env = env; }
  get enabled() { return this.#env.WRITEBACK_ENABLED === 'true' && this.#env.CONSUMER_FILTER_VERIFIED === 'true'; }
  get disabledReason() {
    return this.#env.CONSUMER_FILTER_VERIFIED !== 'true' ? 'consumer_filter_pending' :
      this.#env.WRITEBACK_ENABLED !== 'true' ? 'production_write_disabled' : null;
  }
  job(id: string) { return this.#store.one<Job>('SELECT * FROM writeback_jobs WHERE job_id=?', id); }
  latest(id: string) {
    return this.#store.one<Job>('SELECT * FROM writeback_jobs WHERE annotation_id=? ORDER BY target_rev DESC LIMIT 1', id);
  }
  summary(id: string, rev: number): WritebackSummary & { conflictVersion?: number } {
    const job = this.#store.one<Job>("SELECT * FROM writeback_jobs WHERE annotation_id=? AND status='conflict' ORDER BY target_rev LIMIT 1", id)
      ?? this.latest(id);
    const local = job?.local_evidence_json ? JSON.parse(job.local_evidence_json) : null;
    const remote = job?.remote_evidence_json ? JSON.parse(job.remote_evidence_json) : null;
    const blocked = job?.blocked_reason ?? (!this.enabled && job?.status === 'pending' ? this.disabledReason : null);
    return { jobId: job?.job_id ?? null, targetRev: job?.target_rev ?? rev,
      status: blocked && job?.status === 'pending' ? 'blocked' : job?.status ?? 'superseded',
      blockedReason: blocked, conflictLocalLine: job?.conflict_local_line ?? null,
      localLineByteHash: job?.conflict_byte_hash ?? local?.localLineByteHash ?? null,
      remoteCommitSha: remote?.commitSha ?? null, updatedAt: job?.updated_at ?? null,
      ...(job?.status === 'conflict' ? { conflictVersion: job.conflict_version } : {}) };
  }
  enqueue(annotationId: string, docId: string, rev: number, line: LineData | null, now: number) {
    const prior = this.latest(annotationId);
    const status = prior?.status === 'conflict' || prior?.status === 'blocked' ? 'blocked' : 'pending';
    this.#store.run("UPDATE writeback_jobs SET status='superseded',updated_at=? WHERE annotation_id=? AND status IN ('pending','retryable')",
      iso(now), annotationId);
    this.#store.run('INSERT INTO writeback_jobs(job_id,annotation_id,doc_id,target_rev,op_type,desired_line_text,desired_content_hash,status,blocked_reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      ulid(now), annotationId, docId, rev, line ? 'insert' : 'delete', line?.line ?? null, line?.hash ?? null, status,
      status === 'blocked' ? 'prior_conflict_requires_review' : null, iso(now), iso(now));
  }
  keepApp(job: Job, tombstoneRev: number | null, now: number) {
    const expected = job.local_evidence_json ? JSON.parse(job.local_evidence_json).observedContentHash ?? null : null;
    const target = tombstoneRev === null ? job : this.latest(job.annotation_id);
    if (!target || (tombstoneRev !== null && (target.target_rev !== tombstoneRev || target.op_type !== 'delete' ||
        target.desired_line_text !== null || !['blocked', 'conflict', 'pending', 'retryable'].includes(target.status) ||
        target.blocked_reason === 'lease_recovery_required' || target.blocked_reason === 'writer_recovery_required' ||
        target.blocked_reason === WRITEBACK_INTENT_DIVERGED))) return false;

    if (tombstoneRev !== null) {
      this.#store.run("UPDATE writeback_jobs SET status='superseded',blocked_reason=NULL,updated_at=? WHERE annotation_id=? AND target_rev<? " +
        "AND (status IN ('pending','retryable','conflict') OR (status='blocked' AND COALESCE(blocked_reason,'') NOT IN ('lease_recovery_required','writer_recovery_required',?)))",
        iso(now), job.annotation_id, tombstoneRev, WRITEBACK_INTENT_DIVERGED);
    } else {
      this.#store.run("UPDATE writeback_jobs SET status='pending',blocked_reason=NULL,updated_at=? WHERE annotation_id=? AND target_rev>? AND blocked_reason='prior_conflict_requires_review'",
        iso(now), job.annotation_id, job.target_rev);
    }
    this.#store.run("UPDATE writeback_jobs SET status='pending',op_version=op_version+1,expected_content_hash=?,blocked_reason=NULL,ack_hash=NULL,lease_token=NULL,next_retry_at=NULL,updated_at=? WHERE job_id=?",
      expected, iso(now), target.job_id);
    this.changed(target, now);
    return true;
  }

  abort(job: Job, now: number) {
    this.#store.run("UPDATE writeback_jobs SET status='superseded',blocked_reason=NULL,updated_at=? WHERE annotation_id=? AND target_rev>? " +
      "AND (status IN ('pending','retryable') OR (status='blocked' AND COALESCE(blocked_reason,'') NOT IN ('lease_recovery_required','writer_recovery_required',?)))",
      iso(now), job.annotation_id, job.target_rev, WRITEBACK_INTENT_DIVERGED);
    this.status(job, 'superseded', null, now);
  }

  changed(job: Job, now: number) {
    this.#store.change('writeback', job.annotation_id, this.summary(job.annotation_id, job.target_rev), now);
  }
  status(job: Job, status: WritebackStatus, reason: string | null, now: number) {
    this.#store.run('UPDATE writeback_jobs SET status=?,blocked_reason=?,updated_at=? WHERE job_id=?',
      status, reason, iso(now), job.job_id);
    this.changed(job, now);
  }
  visibleRecovery(now: number) {
    const expired = this.#store.all<Job>("SELECT * FROM writeback_jobs WHERE status='leased' AND lease_expires_at<=?", now);
    for (const job of expired) {
      // Preserve attempt identity so an ACK backed by the writer's local journal can still settle this job.
      this.status(job, 'blocked', 'lease_recovery_required', now);
    }
  }
  lease(device: string, actualEpoch: number | null, requestedEpoch: number, max: number, now: number): WritebackLeaseResponse {
    return this.#store.transaction(() => {
      const writerEpoch = this.#store.num('active_writer_epoch');
      if (requestedEpoch !== writerEpoch || actualEpoch !== writerEpoch) {
        throw new ApiError(409, 'WRITEBACK_EPOCH_STALE', 'Writer epoch changed');
      }
      const response: WritebackLeaseResponse = { writerEpoch, productionWriteEnabled: this.enabled,
        disabledReason: this.disabledReason, jobs: [] };
      if (!this.enabled) return response;
      this.visibleRecovery(now);
      const candidates = this.#store.all<Job>(
        "SELECT j.* FROM writeback_jobs j WHERE j.status IN ('pending','retryable') AND (j.next_retry_at IS NULL OR j.next_retry_at<=?) " +
        "AND NOT EXISTS(SELECT 1 FROM writeback_jobs b WHERE b.doc_id=j.doc_id AND b.status IN ('leased','conflict','blocked') AND " +
        "(b.target_rev<j.target_rev AND b.annotation_id=j.annotation_id OR b.annotation_id<>j.annotation_id OR b.status='leased')) " +
        "AND NOT EXISTS(SELECT 1 FROM writeback_jobs b WHERE b.annotation_id=j.annotation_id AND b.target_rev<j.target_rev AND b.status='retryable') ORDER BY j.created_at,j.target_rev,j.job_id LIMIT 100", now);
      const taken = new Set<string>();
      for (const job of candidates) {
        if (response.jobs.length === max) break;
        if (taken.has(job.doc_id)) continue;
        const doc = this.#store.registry(job.doc_id);
        const cls = doc && classifyPath(doc.active_path);
        if (!doc || doc.status !== 'active' || doc.quarantined || !cls || !isSafeVaultRepoPath(doc.active_path)) { this.status(job, 'blocked', 'document_path_inactive', now); continue; }
        const prior = this.#store.one<Job>(
          "SELECT * FROM writeback_jobs WHERE annotation_id=? AND target_rev<? AND status IN ('applied_local','verified_remote') ORDER BY target_rev DESC LIMIT 1",
          job.annotation_id, job.target_rev);
        const baseline = job.op_version > 1 ? job.expected_content_hash : prior?.desired_content_hash ?? null;
        const operation = job.desired_line_text === null ? 'delete' : baseline ? 'update' : 'insert';
        if (operation === 'delete' && !baseline && job.op_version === 1) { this.status(job, 'superseded', null, now); continue; }
        const token = randomToken(24), expires = now + 120_000;
        this.#store.run("UPDATE writeback_jobs SET status='leased',op_type=?,expected_content_hash=?,lease_token=?,lease_expires_at=?,writer_epoch=?,lease_device_id=?,lease_path_version=?,attempts=attempts+1,blocked_reason=NULL,ack_hash=NULL,updated_at=? WHERE job_id=?",
          operation, baseline, token, expires, writerEpoch, device, doc.path_version, iso(now), job.job_id);
        taken.add(doc.doc_id);
        this.changed(job, now);
        response.jobs.push({ jobId: job.job_id, writerEpoch, annotationId: job.annotation_id, docId: job.doc_id,
          repoId: doc.repo_id, repoRef: REPO_REF, repoPath: doc.active_path, pathVersion: doc.path_version,
          bucket: cls.column + ':' + cls.source, targetRev: job.target_rev, opVersion: job.op_version,
          opType: operation, expectedContentHash: baseline, desiredLineText: job.desired_line_text,
          desiredContentHash: job.desired_content_hash, leaseToken: token, leaseExpiresAt: iso(expires) });
      }
      return response;
    });
  }

  async ack(device: string, ack: WritebackAckRequest, now: number): Promise<WritebackAckResponse> {
    const hash = await sha256Hex(stableJSON(ack));
    const observedContentHash = ack.outcome === 'conflict' && ack.conflictLocalLine !== null ?
      await sha256Hex(ack.conflictLocalLine) : null;
    return this.#store.transaction(() => {
      if (ack.writerEpoch !== this.#store.num('active_writer_epoch')) {
        throw new ApiError(409, 'WRITEBACK_EPOCH_STALE', 'Writer epoch changed');
      }
      const j = this.job(ack.jobId);
      if (!j || j.lease_device_id !== device || j.lease_token !== ack.leaseToken ||
          j.target_rev !== ack.targetRev || j.writer_epoch !== ack.writerEpoch) {
        throw new ApiError(409, 'WRITEBACK_LEASE_EXPIRED', 'Writer attempt invalid');
      }
      if (j.ack_hash === hash) return { jobId: j.job_id, accepted: true, replayed: true, status: j.status };
      const doc = this.#store.registry(j.doc_id);
      const recovery = (ack.outcome === 'retryable' && ack.errorCode === WRITEBACK_INTENT_NOT_APPLIED) ||
        (ack.outcome === 'blocked' && ack.errorCode === WRITEBACK_INTENT_DIVERGED);
      if ((!['leased', 'blocked'].includes(j.status) || j.ack_hash !== null) ||
          (j.status === 'blocked' && j.blocked_reason !== 'lease_recovery_required') ||
          (now > (j.lease_expires_at ?? 0) && ack.outcome !== 'applied_local' && !recovery) ||
          doc?.status !== 'active' || doc.path_version !== j.lease_path_version) {
        throw new ApiError(409, 'WRITEBACK_LEASE_EXPIRED', 'Writer attempt expired or document moved');
      }
      if (ack.outcome === 'applied_local') {
        const correct = j.op_type === 'delete' ? ack.localLineContentHash === null && ack.localLineByteHash === null :
          ack.localLineContentHash === j.desired_content_hash && hex(ack.localLineByteHash) && ack.blockEol !== null && ack.eofFlag !== null;
        if (!correct) throw new ApiError(400, 'WRITEBACK_BYTE_ASSERT_FAILED', 'Missing or inconsistent byte evidence');
      }
      const delay = Math.min(1_800_000, 15_000 * 2 ** Math.min(j.attempts, 8));
      const newer = ack.outcome === 'retryable' ? this.latest(j.annotation_id) : undefined;
      const result = ack.outcome === 'retryable' && newer && newer.target_rev > j.target_rev && newer.status !== 'superseded'
        ? 'superseded' : ack.outcome === 'retryable' && j.attempts >= 8 ? 'blocked' : ack.outcome;
      const local = ack.outcome === 'applied_local' ? ack : ack.outcome === 'conflict' ? { observedContentHash } : null;
      this.#store.run('UPDATE writeback_jobs SET status=?,local_evidence_json=?,conflict_local_line=?,conflict_byte_hash=?,conflict_version=conflict_version+?,blocked_reason=?,ack_hash=?,next_retry_at=?,updated_at=? WHERE job_id=?',
        result, local ? JSON.stringify(local) : null, ack.outcome === 'conflict' ? ack.conflictLocalLine : null,
        ack.outcome === 'conflict' ? ack.observedLocalLineByteHash : null, ack.outcome === 'conflict' ? 1 : 0,
        ack.outcome === 'applied_local' || result === 'superseded' ? null : ack.errorCode, hash, result === 'retryable' ? now + delay : null, iso(now), j.job_id);
      this.changed(j, now);
      return { jobId: j.job_id, accepted: true, replayed: false, status: result };
    });
  }
  verifyRemote(docId: string, commitSha: string, blobSha: string, block: RemoteBlock, now: number) {
    if (block.blockStatus === 'corrupt') return;
    const candidates = this.#store.all<Job>("SELECT * FROM writeback_jobs WHERE doc_id=? AND status='applied_local' AND op_type<>'delete' ORDER BY target_rev", docId);
    for (const job of candidates) {
      const local = this.appliedEvidence(job);
      const target = block.lines.find(line => line.id === job.annotation_id);
      if (local && target?.lineContentHash === job.desired_content_hash && target?.lineByteHash === local.localLineByteHash) {
        this.verifyJob(job, commitSha, blobSha, now);
      }
    }
  }

  verifyRemoteDeletes(docId: string, commitSha: string, blobSha: string, bytes: Uint8Array, now: number) {
    const block = inspectManagedBlock(bytes);
    if (block.status === 'corrupt') return;
    const present = new Set([
      ...block.lines.map(line => line.id),
      ...block.manualLines.map(line => managedLineMarkerId(line.text)),
      ...findOrphanManagedLines(bytes, block).map(line => line.id),
    ]);
    const candidates = this.#store.all<Job>("SELECT * FROM writeback_jobs WHERE doc_id=? AND status='applied_local' AND op_type='delete'", docId);
    for (const job of candidates) {
      const local = this.appliedEvidence(job);
      if (local?.localLineByteHash === null && local.localLineContentHash === null && !present.has(job.annotation_id)) {
        this.verifyJob(job, commitSha, blobSha, now);
      }
    }
  }

  private appliedEvidence(job: Job) {
    if (!job.local_evidence_json) return null;
    const local = JSON.parse(job.local_evidence_json) as WritebackAckRequest;
    if (local.outcome !== 'applied_local' || local.jobId !== job.job_id || local.targetRev !== job.target_rev ||
        local.writerEpoch !== job.writer_epoch || local.leaseToken !== job.lease_token || !hex(local.localFileSha256)) return null;
    return local;
  }

  private verifyJob(job: Job, commitSha: string, blobSha: string, now: number) {
    this.#store.run("UPDATE writeback_jobs SET status='verified_remote',remote_evidence_json=?,updated_at=? WHERE job_id=?",
      JSON.stringify({ commitSha, blobSha }), iso(now), job.job_id);
    this.#store.run("UPDATE writeback_jobs SET status='superseded',updated_at=? WHERE annotation_id=? AND target_rev<? AND status='applied_local'",
      iso(now), job.annotation_id, job.target_rev);
    this.changed(job, now);
  }
}
