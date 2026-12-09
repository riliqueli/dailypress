export const REVIEW_CONTRACT_VERSION = '1.1.0' as const;
export const DEVICE_SCOPES = ['user_session', 'agent_writeback', 'agent_kindle'] as const;
export type Scope = typeof DEVICE_SCOPES[number];
export const PODCAST_TRANSCRIPT_PREFIX = '艺术指导日报/05-播客/文字稿/';
export function isPodcastTranscriptPath(path: string) {
  return path.startsWith(PODCAST_TRANSCRIPT_PREFIX);
}

export const STUDY_DECKS = ['金融', '美学', '哲学', '日语'] as const;
export type StudyDeck = typeof STUDY_DECKS[number];
export type StudyLanguage = 'ja-JP' | 'zh-CN';
export interface StudyFlashcard {
  cardId: string;
  docId: string;
  deck: StudyDeck;
  lang: StudyLanguage;
  front: string;
  back: string;
  extra: string | null;
  cardRev: string;
  sortOrder: number;
}
export interface StudyFlashcardExtraction {
  cards: StudyFlashcard[];
  diagnostics: Array<{ code: 'DUPLICATE_FRONT'; line: number; firstLine: number }>;
}

export type SrsRating = 1 | 2 | 3 | 4 | 'suspend' | 'unsuspend';
export type SrsPhase = 'new' | 'learning' | 'review' | 'suspended';
export interface SrsState {
  cardId: string;
  state: SrsPhase;
  dueAt: string | null;
  intervalDays: number;
  ease: number;
  reps: number;
  lapses: number;
  lastReviewedAt: string | null;
  rev: number;
}
export interface ReviewSettings { dailyNewLimit: number }
export interface FlashcardQueueQuery { deck?: string; newLimit?: number; limit?: number; cursor?: string }
export interface FlashcardQueueItem {
  cardId: string;
  cardRev: string;
  deck: string;
  lang: string;
  front: string;
  back: string;
  extra: string | null;
  docId: string | null;
  docTitle: string | null;
  sourceType: 'study' | CustomCardSource;
  sourceId: string | null;
  srsState: SrsState;
}
export interface FlashcardQueueResponse {
  catalogRev: number;
  localDate: string;
  dailyNewLimit: number;
  newReviewedToday: number;
  dueTotal: number;
  newRemainingTotal: number;
  hasMore: boolean;
  nextCursor: string | null;
  items: FlashcardQueueItem[];
}
export interface FlashcardRateRequest {
  opId: string;
  cardId: string;
  cardRev: string;
  baseSrsRev: number;
  rating: SrsRating;
}
export interface FlashcardRateResponse {
  srsState: SrsState;
  localDate: string;
  dueTotal: number;
  newReviewedToday: number;
  newRemainingTotal: number;
}
export type CustomCardSource = 'kindle' | 'annotation' | 'manual' | 'obsidian';
export interface CustomCardFields { deck: string; lang: string; front: string; back: string; extra: string | null }
export interface CustomCardCreateRequest extends Partial<CustomCardFields> {
  opId: string;
  sourceType: CustomCardSource;
  sourceId?: string;
}
export interface CustomCardUpdateRequest extends Partial<CustomCardFields> { opId: string; baseRev: number }
export interface CustomCardDeleteRequest { opId: string; baseRev: number }
export interface CustomCardRecord extends CustomCardFields {
  cardId: string;
  cardRev: string;
  sourceType: CustomCardSource;
  sourceId: string | null;
  deletedAt: string | null;
  rev: number;
}
export interface ObsidianFlashcardImportItem {
  sourceKey: string;
  deck: string;
  lang: string;
  front: string;
  back: string;
  extra: string | null;
  deleted?: boolean;
}
export interface ObsidianFlashcardImportRequest {
  batchId: string;
  items: ObsidianFlashcardImportItem[];
}
export interface ObsidianFlashcardImportResponse {
  batchId: string;
  inserted: number;
  updated: number;
  deleted: number;
  replayed: boolean;
  totalObsidianCards: number;
}

export const KINDLE_SOURCE_ORIGINS = ['kindle_clippings', 'readwise_import', 'readest_import', 'web_clipping'] as const;
export type KindleSourceOrigin = typeof KINDLE_SOURCE_ORIGINS[number];
export type ReviewStatus = 'active' | 'favorite' | 'less' | 'discarded';
export interface KindleImportItem {
  bookSourceKey: string;
  rawTitle: string;
  author: string;
  text: string;
  note: string;
  location: string | null;
  locationType: string | null;
  highlightedAt: string | null;
  sourceRecordKey: string;
}
export interface KindleImportRequest {
  batchId: string;
  sourceOrigin: KindleSourceOrigin;
  lastSyncedEntry?: string;
  items: KindleImportItem[];
}
export interface KindleStatusResponse {
  bookCount: number;
  highlightCount: number;
  lastSyncedEntry: string | null;
}
export interface KindleImportResponse extends KindleStatusResponse { batchId: string; inserted: number; updated: number; replayed: boolean }
export interface KindleBook {
  bookId: string;
  rawTitle: string;
  displayTitle: string;
  author: string;
  highlightCount: number;
  lastHighlightedAt: string | null;
  rev: number;
  sourceOrigin?: KindleSourceOrigin | null;
}
export interface KindleHighlight {
  highlightId: string;
  bookId: string;
  text: string;
  note: string;
  noteEdited: boolean;
  location: string | null;
  locationType: string | null;
  highlightedAt: string | null;
  sourceOrigin: KindleSourceOrigin;
  sourceUrl?: string | null;
  reviewStatus: ReviewStatus;
  reviewCount: number;
  nextEligibleAt: string | null;
  rev: number;
}
export interface KindleBookUpdateRequest { displayTitle: string; baseRev?: number }
export interface KindleHighlightUpdateRequest { note?: string; reviewStatus?: ReviewStatus; baseRev?: number }
export interface KindleBooksQuery { cursor?: string; limit?: number; sourceOrigin?: KindleSourceOrigin }
export interface KindleHighlightsQuery extends KindleBooksQuery { bookId?: string; q?: string; status?: ReviewStatus }
export interface ReviewPage<T> { items: T[]; nextCursor: string | null }
export type DailyReviewItemType = 'kindle' | 'annotation';
export type DailyReviewAction = 'keep' | 'favorite' | 'less' | 'discard';
export interface DailyReviewNextRequest { opId: string; localDate: string; expectedBatchNo: number; size?: number }
export interface DailyReviewActionRequest {
  opId: string;
  localDate: string;
  batchNo: number;
  itemType: DailyReviewItemType;
  itemId: string;
  action: DailyReviewAction;
  expectedRev: number;
}
export interface DailyReviewItem {
  itemType: DailyReviewItemType;
  itemId: string;
  status: 'pending' | 'done' | 'unavailable';
  action: DailyReviewAction | null;
  rev: number;
  text: string | null;
  note: string | null;
  docId: string | null;
  docTitle: string | null;
  bookId: string | null;
  bookTitle: string | null;
  customCardId: string | null;
  sourceOrigin?: KindleSourceOrigin | null;
  sourceUrl?: string | null;
}
export interface DailyReviewResponse {
  localDate: string;
  batchNo: number;
  exhausted: boolean;
  items: DailyReviewItem[];
}
export interface ReviewSummaryResponse extends KindleStatusResponse, ReviewSettings {
  dueCount: number;
  newAvailableToday: number;
  newReviewedToday: number;
  totalStudyCards: number;
  totalCustomCards: number;
  byDeck: Array<{ deck: string; total: number; due: number; newCount: number }>;
  streakDays: number;
  catalogReady: boolean;
  todayBatchNo: number;
  todayDone: number;
  todayTotal: number;
}
export type ReviewExportEntity = 'books' | 'highlights' | 'srs' | 'custom_cards' | 'srs_log' | 'kindle_sources' | 'daily_sets' | 'daily_members' | 'review_items';
export type ReviewExportRecord = KindleBook | KindleHighlight | SrsState | CustomCardRecord | Record<string, unknown>;
export interface ReviewExportResponse extends ReviewPage<ReviewExportRecord> { entity: ReviewExportEntity; reviewDataRev: number }
