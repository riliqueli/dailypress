/**
 * @daily-reader/contract — v1.0-draft.2
 * 权威前后端共享契约（全链路 wire 统一 camelCase；Gemini 统筹维护，Claude/Codex 只读引用）
 */

export const CONTRACT_VERSION = '1.0.0-draft.2' as const;
export const SEARCH_NORM_VERSION = 'norm_v1' as const;
export const MANAGED_BLOCK_VERSION = 'v1' as const;
export const MANAGED_BLOCK_START_LF = '<!-- daily-reader:v1:start -->' as const;
export const MANAGED_BLOCK_START_NO_EOF_NL = '<!-- daily-reader:v1:start eof=0 -->' as const;
export const MANAGED_BLOCK_END = '<!-- daily-reader:v1:end -->' as const;
export const SEARCH_BOUNDARY_TOKEN = 'drb0sep' as const;
export const ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export type ColumnKey = 'art' | 'news' | 'study';
export type SourceKey = 'claude' | 'gpt' | 'gemini';
export type DocKind =
  | 'issue'
  | 'supplement'
  | 'deep_claude'
  | 'deep_gpt'
  | 'deep_self'
  | 'card'
  | 'meta';

export type PairStatus = 'none' | 'resolved' | 'missing' | 'ambiguous';

export type DocLinkItem =
  | {
      occurrenceIdx: number;
      rawTarget: string;
      heading: string | null;
      alias: string | null;
      status: 'resolved';
      targetDocId: string;
    }
  | {
      occurrenceIdx: number;
      rawTarget: string;
      heading: string | null;
      alias: string | null;
      status: 'ambiguous';
      candidateDocIds: string[];
    }
  | {
      occurrenceIdx: number;
      rawTarget: string;
      heading: string | null;
      alias: string | null;
      status: 'missing';
    };

export interface DocSummary {
  docId: string;
  repoPath: string;
  column: ColumnKey;
  source: SourceKey;
  docKind: DocKind;
  issueDate: string | null;
  title: string;
  excerpt: string;
  bannerUrl: string | null;
  pairOfDocId: string | null;
  pairStatus: PairStatus;
  tags: string[];
  hasMath: boolean;
  hasCallout: boolean;
  hasTable: boolean;
  displayRev: string;
  contentRev: string;
  deletedAt: string | null;
}

export interface PairedEntryGroup {
  primaries: DocSummary[]; // 支持同日同源多篇或补刊，按稳定序排列
  deepReadings: DocSummary[];
}

export interface ColumnEditionGroup {
  column: ColumnKey;
  claudeGroup: PairedEntryGroup;
  gptGroup: PairedEntryGroup;
  geminiSupplementGroup: PairedEntryGroup;
  readyPrimaryCount: number;
  expectedPrimaryCount: number;
}

export interface EditionDay {
  issueDate: string;
  columns: Record<ColumnKey, ColumnEditionGroup>;
}

export interface EditionsResponse {
  projectionEpoch: number;
  from: string;
  to: string;
  editions: EditionDay[];
}

export interface DocumentDetail extends DocSummary {
  gitBlobSha: string;
  bodyMd: string;
  canonicalText: string;
  links: DocLinkItem[];
  backlinks: Array<{
    docId: string;
    title: string;
    column: ColumnKey;
    source: SourceKey;
    issueDate: string | null;
  }>;
  pairedDeepReadings: DocSummary[];
  pairedSourceDoc: DocSummary | null;
}

export interface TextQuoteAnchor {
  contentRev: string;
  exact: string;
  prefix: string;
  suffix: string;
  startUtf16: number; // inclusive
  endUtf16: number;   // exclusive, startUtf16 < endUtf16
}

export type WritebackStatus =
  | 'pending'
  | 'leased'
  | 'applied_local'
  | 'verified_remote'
  | 'conflict'
  | 'blocked'
  | 'retryable'
  | 'superseded';

export interface WritebackSummary {
  jobId: string | null;
  targetRev: number;
  status: WritebackStatus;
  blockedReason: string | null;
  conflictLocalLine: string | null;
  localLineByteHash: string | null;
  remoteCommitSha: string | null;
  updatedAt: string | null;
}

export type AnnotationRecord =
  | {
      id: string; // 26-char Crockford ULID
      docId: string;
      kind: 'highlight';
      anchor: TextQuoteAnchor;
      noteText: string;
      rev: number;
      deletedAt: string | null;
      createdAt: string;
      updatedAt: string;
      writeback: WritebackSummary;
    }
  | {
      id: string;
      docId: string;
      kind: 'doc_note';
      anchor: null;
      noteText: string;
      rev: number;
      deletedAt: string | null;
      createdAt: string;
      updatedAt: string;
      writeback: WritebackSummary;
    };

export interface ReadStateRecord {
  docId: string;
  isRead: boolean;
  readAt: string | null;
  readRev: number;
  bookmarked: boolean;
  bookmarkRev: number;
  paragraphIndex: number;
  positionContentRev: string | null;
  positionRev: number;
  updatedAt: string;
}

export type ClientOpPayload =
  | { type: 'read.set'; docId: string; isRead: boolean; baseRev: number }
  | {
      type: 'position.set';
      docId: string;
      paragraphIndex: number;
      contentRev: string;
      baseRev: number;
    }
  | { type: 'bookmark.set'; docId: string; bookmarked: boolean; baseRev: number }
  | {
      type: 'annotation.upsert';
      id: string;
      docId: string;
      kind: 'highlight';
      anchor: TextQuoteAnchor;
      noteText: string;
      baseRev: number; // 0 表示仅创建
    }
  | {
      type: 'annotation.upsert';
      id: string;
      docId: string;
      kind: 'doc_note';
      anchor: null;
      noteText: string;
      baseRev: number;
    }
  | { type: 'annotation.delete'; id: string; docId: string; baseRev: number }
  | {
      type: 'writeback.resolve_conflict';
      annotationId: string;
      jobId: string;
      baseRev: number;
      conflictVersion: number;
      localLinePresence: 'present' | 'missing';
      observedLocalLineByteHash: string | null;
      resolution: 'keep_app' | 'keep_local_as_manual' | 'abort_writeback';
    };

export interface ClientOpEnvelope {
  opId: string; // ULID，与鉴权推导的 deviceId 组成幂等键
  deviceId?: string; // 若提供须与会话绑定一致
  payload: ClientOpPayload;
}

export interface OpsBatchRequest {
  ops: ClientOpEnvelope[]; // 单批上限 50
}

export type OpResultItem =
  | { opId: string; status: 'applied' | 'replayed'; seq: number; entityRev?: number }
  | { opId: string; status: 'conflict'; code: ErrorCode; serverRev: number; serverEntity?: unknown }
  | { opId: string; status: 'rejected'; code: ErrorCode; message: string };

export interface OpsBatchResponse {
  storageEpoch: number;
  headSeq: number;
  results: OpResultItem[];
}

export interface SyncChangeItem {
  seq: number;
  entityType: 'read_state' | 'annotation' | 'writeback';
  entityId: string;
  payload: unknown;
  createdAt: string;
}

export interface SyncResponse {
  storageEpoch: number;
  fromSeq: number;
  nextSeq: number;
  headSeq: number;
  hasMore: boolean;
  changes: SyncChangeItem[];
}

export interface SearchHit {
  docId: string;
  title: string;
  column: ColumnKey;
  source: SourceKey;
  docKind: DocKind;
  issueDate: string | null;
  snippet: string;
  matchRanges: Array<[number, number]>; // 相对 snippet 自身的 UTF-16 半开区间 [start, end)
}

export interface SearchResponse {
  projectionEpoch: number;
  normVersion: typeof SEARCH_NORM_VERSION;
  hits: SearchHit[];
  nextCursor: string | null;
}

export interface DigestItem {
  docId: string;
  column: ColumnKey;
  source: SourceKey;
  docKind: DocKind;
  issueDate: string;
  title: string;
  excerpt: string;
  deleted: boolean;
}

export interface DigestDetail {
  digestId: string;
  localDate: string; // Asia/Shanghai YYYY-MM-DD
  slot: '18:30';
  projectionEpoch: number;
  loSeq: number;
  hiSeq: number;
  createdAt: string;
  expiresAt: string;
  items: DigestItem[];
}

export interface WritebackLeaseRequest {
  writerEpoch: number;
  maxJobs: number; // 1..10
}

export interface WritebackLeaseJob {
  jobId: string;
  writerEpoch: number;
  annotationId: string;
  docId: string;
  repoId: string;
  repoRef: string;
  repoPath: string;
  pathVersion: number;
  bucket: string; // `${column}:${owner}`
  targetRev: number;
  opVersion: number;
  opType: 'insert' | 'update' | 'delete';
  expectedContentHash: string | null; // 行内容哈希（无 EOL）。delete 时 null 只允许确认目标已缺失。
  desiredLineText: string | null;     // 无 EOL 的确定性托管行原文
  desiredContentHash: string | null;  // 无 EOL 目标行 SHA-256 hex lowercase
  leaseToken: string;
  leaseExpiresAt: string;
}

export interface WritebackLeaseResponse {
  writerEpoch: number;
  productionWriteEnabled: boolean;
  disabledReason: string | null;
  jobs: WritebackLeaseJob[];
}

export const WRITEBACK_INTENT_NOT_APPLIED = 'WRITEBACK_INTENT_NOT_APPLIED';
export const WRITEBACK_INTENT_DIVERGED = 'WRITEBACK_INTENT_DIVERGED';

export type WritebackAckRequest =
  | {
      writerEpoch: number;
      leaseToken: string;
      jobId: string;
      targetRev: number;
      outcome: 'applied_local';
      localLineByteHash: string | null; // delete 为 null，insert/update 必填
      localLineContentHash: string | null;
      localFileSha256: string;
      blockEol: 'LF' | 'CRLF' | null;
      eofFlag: 0 | 1 | null;
    }
  | {
      writerEpoch: number;
      leaseToken: string;
      jobId: string;
      targetRev: number;
      outcome: 'conflict';
      conflictLocalLine: string | null;
      observedLocalLineByteHash: string | null;
      localFileSha256: string;
      errorCode: string;
    }
  | {
      writerEpoch: number;
      leaseToken: string;
      jobId: string;
      targetRev: number;
      outcome: 'blocked' | 'retryable';
      errorCode: string;
      detail?: string;
    };

export interface WritebackAckResponse {
  jobId: string;
  accepted: boolean;
  replayed: boolean;
  status: WritebackStatus;
}

export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_SCOPE'
  | 'DEVICE_REVOKED'
  | 'CSRF_REJECTED'
  | 'PAIRING_INVALID'
  | 'PAIRING_LOCKED'
  | 'DOC_NOT_FOUND'
  | 'DOC_DELETED'
  | 'DIGEST_NOT_FOUND'
  | 'REV_CONFLICT'
  | 'OP_PAYLOAD_MISMATCH'
  | 'RESYNC_REQUIRED'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'REVIEW_NEW_LIMIT_REACHED'
  | 'WRITEBACK_EPOCH_STALE'
  | 'WRITEBACK_LEASE_EXPIRED'
  | 'WRITEBACK_BYTE_ASSERT_FAILED'
  | 'WRITEBACK_PATH_REJECTED'
  | 'PROJECTION_NOT_READY'
  | 'UPSTREAM_UNAVAILABLE';

export interface ErrorResponse {
  code: ErrorCode;
  message: string;
  requestId: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export * from './managedBlock.ts';
export * from './searchNorm.ts';
export * from './validators.ts';
export * from './review.ts';
