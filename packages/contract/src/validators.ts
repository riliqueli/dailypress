/**
 * 轻量零依赖运行时 Schema 校验器（Worker / Plugin / Web 共享）
 */

import {
  ISO_DATE_REGEX,
  ULID_REGEX,
  type ClientOpEnvelope,
  type WritebackAckRequest,
} from './index.ts';
import { isPodcastTranscriptPath } from './review.ts';

export interface ValidationResult<T> {
  ok: true;
  value: T;
}

export interface ValidationError {
  ok: false;
  message: string;
}

export function isValidUlid(v: unknown): v is string {
  return typeof v === 'string' && ULID_REGEX.test(v);
}

export function isValidIsoDate(v: unknown): v is string {
  return typeof v === 'string' && ISO_DATE_REGEX.test(v);
}

export function isValidHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function isSafeVaultRepoPath(repoPath: unknown): repoPath is string {
  if (typeof repoPath !== 'string' || !repoPath.endsWith('.md') || repoPath.length > 512) return false;
  if (repoPath.includes('\\') || repoPath.includes('..') || repoPath.startsWith('/')) return false;
  if (isPodcastTranscriptPath(repoPath) || /冲突|conflict/i.test(repoPath)) return false;
  return (
    repoPath.startsWith('艺术指导日报/') ||
    repoPath.startsWith('新知日报/') ||
    repoPath.startsWith('学习日报/')
  );
}

export function validateClientOpEnvelope(raw: unknown): ValidationResult<ClientOpEnvelope> | ValidationError {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'op must be object' };
  const obj = raw as Record<string, unknown>;
  if (!isValidUlid(obj.opId)) return { ok: false, message: 'invalid opId ULID' };
  if (obj.deviceId !== undefined && (typeof obj.deviceId !== 'string' || obj.deviceId.length < 4 || obj.deviceId.length > 128)) {
    return { ok: false, message: 'invalid deviceId' };
  }
  const p = obj.payload as Record<string, unknown> | undefined;
  if (!p || typeof p !== 'object' || typeof p.type !== 'string') {
    return { ok: false, message: 'invalid payload' };
  }

  switch (p.type) {
    case 'read.set':
      if (!isValidUlid(p.docId) || typeof p.isRead !== 'boolean' || !Number.isInteger(p.baseRev) || (p.baseRev as number) < 0) {
        return { ok: false, message: 'invalid read.set payload' };
      }
      break;
    case 'bookmark.set':
      if (!isValidUlid(p.docId) || typeof p.bookmarked !== 'boolean' || !Number.isInteger(p.baseRev) || (p.baseRev as number) < 0) {
        return { ok: false, message: 'invalid bookmark.set payload' };
      }
      break;
    case 'position.set':
      if (
        !isValidUlid(p.docId) ||
        !Number.isInteger(p.paragraphIndex) ||
        (p.paragraphIndex as number) < 0 ||
        typeof p.contentRev !== 'string' ||
        !/^[a-f0-9]{64}$/.test(p.contentRev) ||
        !Number.isInteger(p.baseRev) ||
        (p.baseRev as number) < 0
      ) {
        return { ok: false, message: 'invalid position.set payload' };
      }
      break;
    case 'annotation.upsert': {
      if (
        !isValidUlid(p.id) ||
        !isValidUlid(p.docId) ||
        typeof p.noteText !== 'string' ||
        p.noteText.trim().length === 0 ||
        p.noteText.length > 4000 ||
        !Number.isInteger(p.baseRev) ||
        (p.baseRev as number) < 0
      ) {
        return { ok: false, message: 'invalid annotation.upsert base fields' };
      }
      if (p.kind === 'highlight') {
        const a = p.anchor as Record<string, unknown> | undefined;
        if (
          !a ||
          typeof a !== 'object' ||
          typeof a.contentRev !== 'string' ||
          !/^[a-f0-9]{64}$/.test(a.contentRev) ||
          typeof a.exact !== 'string' ||
          a.exact.trim().length === 0 ||
          a.exact.length > 1000 ||
          typeof a.prefix !== 'string' ||
          typeof a.suffix !== 'string' ||
          !Number.isInteger(a.startUtf16) ||
          !Number.isInteger(a.endUtf16) ||
          (a.startUtf16 as number) < 0 ||
          (a.endUtf16 as number) <= (a.startUtf16 as number)
        ) {
          return { ok: false, message: 'invalid highlight anchor' };
        }
      } else if (p.kind === 'doc_note') {
        if (p.anchor !== null) return { ok: false, message: 'doc_note anchor must be null' };
      } else {
        return { ok: false, message: 'invalid annotation kind' };
      }
      break;
    }
    case 'annotation.delete':
      if (!isValidUlid(p.id) || !isValidUlid(p.docId) || !Number.isInteger(p.baseRev) || (p.baseRev as number) < 1) {
        return { ok: false, message: 'invalid annotation.delete payload' };
      }
      break;
    case 'writeback.resolve_conflict':
      if (
        !isValidUlid(p.annotationId) ||
        !isValidUlid(p.jobId) ||
        !Number.isInteger(p.baseRev) ||
        !Number.isInteger(p.conflictVersion) ||
        (p.localLinePresence !== 'present' && p.localLinePresence !== 'missing') ||
        (p.resolution !== 'keep_app' && p.resolution !== 'keep_local_as_manual' && p.resolution !== 'abort_writeback')
      ) {
        return { ok: false, message: 'invalid writeback.resolve_conflict payload' };
      }
      break;
    default:
      return { ok: false, message: `unsupported op type: ${p.type}` };
  }

  return { ok: true, value: raw as ClientOpEnvelope };
}

export function validateWritebackAck(raw: unknown): ValidationResult<WritebackAckRequest> | ValidationError {
  if (!raw || typeof raw !== 'object') return { ok: false, message: 'ack must be object' };
  const a = raw as Record<string, unknown>;
  if (
    !Number.isInteger(a.writerEpoch) ||
    (a.writerEpoch as number) < 1 ||
    typeof a.leaseToken !== 'string' ||
    a.leaseToken.length < 16 ||
    !isValidUlid(a.jobId) ||
    !Number.isInteger(a.targetRev) ||
    (a.targetRev as number) < 1
  ) {
    return { ok: false, message: 'invalid ack envelope fields' };
  }
  if (a.outcome === 'applied_local') {
    if (typeof a.localFileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.localFileSha256)) {
      return { ok: false, message: 'applied_local requires valid localFileSha256' };
    }
    return { ok: true, value: raw as WritebackAckRequest };
  }
  if (a.outcome === 'conflict') {
    if (typeof a.localFileSha256 !== 'string' || typeof a.errorCode !== 'string' || !a.errorCode) {
      return { ok: false, message: 'conflict requires localFileSha256 and errorCode' };
    }
    return { ok: true, value: raw as WritebackAckRequest };
  }
  if (a.outcome === 'blocked' || a.outcome === 'retryable') {
    if (typeof a.errorCode !== 'string' || !a.errorCode) {
      return { ok: false, message: `${a.outcome} requires errorCode` };
    }
    return { ok: true, value: raw as WritebackAckRequest };
  }
  return { ok: false, message: 'invalid outcome' };
}
