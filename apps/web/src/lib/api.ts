import type {
  AnnotationRecord,
  ClientOpEnvelope,
  ColumnKey,
  CustomCardCreateRequest,
  CustomCardDeleteRequest,
  CustomCardRecord,
  CustomCardUpdateRequest,
  DailyReviewActionRequest,
  DailyReviewNextRequest,
  DailyReviewResponse,
  DigestDetail,
  DocumentDetail,
  EditionsResponse,
  ErrorResponse,
  FlashcardQueueQuery,
  FlashcardQueueResponse,
  FlashcardRateRequest,
  FlashcardRateResponse,
  KindleBook,
  KindleBooksQuery,
  KindleBookUpdateRequest,
  KindleHighlight,
  KindleHighlightsQuery,
  KindleHighlightUpdateRequest,
  OpsBatchResponse,
  ReadStateRecord,
  ReviewExportEntity,
  ReviewExportResponse,
  ReviewPage,
  ReviewSettings,
  ReviewSummaryResponse,
  Scope,
  SearchResponse,
  SourceKey,
  SyncResponse,
} from '@daily-reader/contract';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(status: number, err: Partial<ErrorResponse>, fallbackMsg: string) {
    super(err.message || fallbackMsg);
    this.status = status;
    this.code = err.code || 'UNKNOWN_ERROR';
    this.retryable = Boolean(err.retryable);
    this.details = err.details;
  }
}

export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  scope: Scope;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  writerEpoch: number | null;
}

export interface AccountSnapshot {
  storageEpoch: number;
  headSeq: number;
  readState: ReadStateRecord[];
  annotations: AnnotationRecord[];
}

export interface PairingStartResponse {
  code: string;
  pollToken: string;
  pollSecret: string;
  expiresAt: string;
}

export interface PairingPollResponse {
  status: 'pending' | 'approved';
  deviceId?: string;
  scope?: Scope;
  writerEpoch?: number | null;
  expiresAt?: string;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    throw new ApiClientError(res.status, (parsed as Partial<ErrorResponse>) || {}, `HTTP ${res.status}`);
  }
  return parsed as T;
}

export const api = {
  health: () => req<{ ok: boolean; contractVersion: string; vapidPublicKey?: string | null }>('/v1/health'),

  bootstrap: (bootstrapSecret: string, deviceName: string) =>
    req<{ status: string; deviceId: string; expiresAt: string }>('/v1/auth/bootstrap', {
      method: 'POST',
      body: JSON.stringify({ bootstrapSecret, deviceName }),
    }),

  startPairing: (deviceName: string, scope: Scope = 'user_session') =>
    req<PairingStartResponse>('/v1/auth/device-code/start', {
      method: 'POST',
      body: JSON.stringify({ deviceName, scope }),
    }),

  pollPairing: (pollToken: string, pollSecret: string) =>
    req<PairingPollResponse>('/v1/auth/device-code/poll', {
      method: 'POST',
      body: JSON.stringify({ pollToken, pollSecret }),
    }),

  approvePairing: (code: string, scope: Scope) =>
    req<{ approved: boolean; scope: Scope; deviceName: string }>('/v1/auth/device-code/approve', {
      method: 'POST',
      body: JSON.stringify({ code, scope }),
    }),

  devices: () => req<{ devices: DeviceInfo[] }>('/v1/auth/devices'),

  revokeDevice: (deviceId: string) =>
    req<{ ok: boolean }>(`/v1/auth/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),

  logout: () => req<{ ok: boolean }>('/v1/auth/logout', { method: 'POST' }),

  editions: (from: string, to: string) =>
    req<EditionsResponse>(`/v1/editions?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),

  docDetail: (docId: string) => req<DocumentDetail>(`/v1/docs/${encodeURIComponent(docId)}`),

  search: (params: {
    q: string;
    column?: ColumnKey | '';
    source?: SourceKey | '';
    from?: string;
    to?: string;
    cursor?: string | null;
  }) => {
    const sp = new URLSearchParams({ q: params.q });
    if (params.column) sp.set('column', params.column);
    if (params.source) sp.set('source', params.source);
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    if (params.cursor) sp.set('cursor', params.cursor);
    return req<SearchResponse>(`/v1/search?${sp.toString()}`);
  },

  exportSnapshot: () => req<AccountSnapshot>('/v1/me/export'),

  sync: (since: number, epoch?: number, limit = 150) => {
    const sp = new URLSearchParams({ since: String(since), limit: String(limit) });
    if (epoch !== undefined) sp.set('epoch', String(epoch));
    return req<SyncResponse>(`/v1/me/sync?${sp.toString()}`);
  },

  submitOps: (ops: ClientOpEnvelope[]) =>
    req<OpsBatchResponse>('/v1/me/ops', {
      method: 'POST',
      body: JSON.stringify({ ops }),
    }),

  digest: (digestId: string) => req<DigestDetail>(`/v1/digests/${encodeURIComponent(digestId)}`),

  markDigestOpen: (digestId: string) =>
    req<{ ok: boolean }>('/v1/push/open', {
      method: 'POST',
      body: JSON.stringify({ digestId }),
    }),

  subscribePush: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    req<{ subId: string; gen: number }>('/v1/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(sub),
    }),

  unsubscribePush: (subId: string) =>
    req<{ ok: boolean }>(`/v1/push/subscribe/${encodeURIComponent(subId)}`, { method: 'DELETE' }),

  rotateCalendarToken: () => req<{ token: string }>('/v1/calendar/token', { method: 'POST' }),

  // ---------- Contract v1.1: 闪卡复习 + 每日回顾 + Kindle 书库 ----------
  reviewSummary: () => req<ReviewSummaryResponse>('/v1/review/summary'),

  updateReviewSettings: (body: ReviewSettings) =>
    req<ReviewSettings>('/v1/review/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  flashcardQueue: (params: FlashcardQueueQuery = {}) => {
    const sp = new URLSearchParams();
    if (params.deck && params.deck !== 'all') sp.set('deck', params.deck);
    if (params.newLimit !== undefined) sp.set('newLimit', String(params.newLimit));
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    if (params.cursor) sp.set('cursor', params.cursor);
    const qs = sp.toString();
    return req<FlashcardQueueResponse>(`/v1/review/flashcards/queue${qs ? `?${qs}` : ''}`);
  },

  rateFlashcard: (body: FlashcardRateRequest) =>
    req<FlashcardRateResponse>('/v1/review/flashcards/rate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  createCustomCard: (body: CustomCardCreateRequest) =>
    req<CustomCardRecord>('/v1/review/flashcards/custom', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateCustomCard: (cardId: string, body: CustomCardUpdateRequest) =>
    req<CustomCardRecord>(`/v1/review/flashcards/custom/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteCustomCard: (cardId: string, body: CustomCardDeleteRequest) =>
    req<{ deleted: boolean; cardId: string }>(`/v1/review/flashcards/custom/${encodeURIComponent(cardId)}`, {
      method: 'DELETE',
      body: JSON.stringify(body),
    }),

  dailyReview: (size = 8) => req<DailyReviewResponse>(`/v1/review/daily?size=${encodeURIComponent(String(size))}`),

  nextDailyReviewBatch: (body: DailyReviewNextRequest) =>
    req<DailyReviewResponse>('/v1/review/daily/next-batch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  actDailyReview: (body: DailyReviewActionRequest) =>
    req<DailyReviewResponse>('/v1/review/daily/action', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  kindleBooks: (params: KindleBooksQuery = {}) => {
    const sp = new URLSearchParams();
    if (params.sourceOrigin) sp.set('sourceOrigin', params.sourceOrigin);
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return req<ReviewPage<KindleBook>>(`/v1/kindle/books${qs ? `?${qs}` : ''}`);
  },

  updateKindleBook: (bookId: string, body: KindleBookUpdateRequest) =>
    req<KindleBook>(`/v1/kindle/books/${encodeURIComponent(bookId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  kindleHighlights: (params: KindleHighlightsQuery = {}) => {
    const sp = new URLSearchParams();
    if (params.sourceOrigin) sp.set('sourceOrigin', params.sourceOrigin);
    if (params.bookId) sp.set('bookId', params.bookId);
    if (params.q) sp.set('q', params.q);
    if (params.status) sp.set('status', params.status);
    if (params.cursor) sp.set('cursor', params.cursor);
    if (params.limit !== undefined) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return req<ReviewPage<KindleHighlight>>(`/v1/kindle/highlights${qs ? `?${qs}` : ''}`);
  },

  updateKindleHighlight: (highlightId: string, body: KindleHighlightUpdateRequest) =>
    req<KindleHighlight>(`/v1/kindle/highlights/${encodeURIComponent(highlightId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  reviewExport: (entity: ReviewExportEntity, cursor?: string | null, limit = 100, reviewDataRev?: number) => {
    const sp = new URLSearchParams({ entity, limit: String(limit) });
    if (cursor) sp.set('cursor', cursor);
    if (reviewDataRev !== undefined) sp.set('reviewDataRev', String(reviewDataRev));
    return req<ReviewExportResponse>(`/v1/review/export?${sp.toString()}`);
  },
};
