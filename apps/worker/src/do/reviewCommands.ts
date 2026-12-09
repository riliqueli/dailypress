import type { CustomCardCreateRequest, CustomCardDeleteRequest, CustomCardUpdateRequest, DailyReviewActionRequest,
  DailyReviewNextRequest, FlashcardQueueQuery, FlashcardRateRequest, KindleBooksQuery, KindleBookUpdateRequest,
  KindleHighlightsQuery, KindleHighlightUpdateRequest, KindleImportRequest, ObsidianFlashcardImportRequest,
  ReviewExportEntity, ReviewSettings } from '@daily-reader/contract';
import type { Claims } from '../core.ts';
import type { Store } from './storage.ts';
import type { StudyCatalog } from './studyCatalog.ts';
import { DailyReview } from './dailyReview.ts';
import { Flashcards } from './flashcards.ts';
import { KindleLibrary } from './kindle.ts';
import { exportReview } from './reviewExport.ts';
import { ReviewOperations } from './reviewOperations.ts';

export type ReviewCommand =
  | { action: 'review.summary' | 'kindle.status' }
  | { action: 'review.queue'; query: FlashcardQueueQuery }
  | { action: 'review.settings'; body: ReviewSettings }
  | { action: 'review.rate'; body: FlashcardRateRequest }
  | { action: 'review.custom.create'; body: CustomCardCreateRequest }
  | { action: 'review.custom.edit'; id: string; body: CustomCardUpdateRequest }
  | { action: 'review.custom.delete'; id: string; body: CustomCardDeleteRequest }
  | { action: 'review.daily'; size: number }
  | { action: 'review.daily.next'; body: DailyReviewNextRequest }
  | { action: 'review.daily.action'; body: DailyReviewActionRequest }
  | { action: 'review.export'; entity: ReviewExportEntity; cursor?: string; limit: number; expectedRev?: number }
  | { action: 'kindle.import'; body: KindleImportRequest }
  | { action: 'obsidian.flashcards.import'; body: ObsidianFlashcardImportRequest }
  | { action: 'kindle.books'; query: KindleBooksQuery }
  | { action: 'kindle.highlights'; query: KindleHighlightsQuery }
  | { action: 'kindle.book.update'; id: string; body: KindleBookUpdateRequest }
  | { action: 'kindle.highlight.update'; id: string; body: KindleHighlightUpdateRequest };

export type InternalReviewCommand = { action: 'review'; claim: Claims; command: ReviewCommand };

export class ReviewCommands {
  #flashcards: Flashcards;
  #kindle: KindleLibrary;
  #daily: DailyReview;
  #s: Store;
  #catalog: StudyCatalog;

  constructor(store: Store, catalog: StudyCatalog) {
    this.#s = store; this.#catalog = catalog;
    const ops = new ReviewOperations(store);
    this.#flashcards = new Flashcards(store, catalog, ops);
    this.#kindle = new KindleLibrary(store, ops);
    this.#daily = new DailyReview(store, ops);
  }

  run(command: ReviewCommand, deviceId: string, now: number, authorize: () => void) {
    switch (command.action) {
      case 'review.summary':
        this.#catalog.requireReady();
        return { ...this.#flashcards.summary(now), ...this.#daily.summary(now), ...this.#kindle.status() };
      case 'review.queue': return this.#flashcards.queue(command.query, now);
      case 'review.settings': return this.#flashcards.changeSettings(command.body);
      case 'review.rate': return this.#flashcards.rate(deviceId, command.body, now, authorize);
      case 'review.custom.create': return this.#flashcards.create(deviceId, command.body, now, authorize);
      case 'review.custom.edit': return this.#flashcards.edit(deviceId, command.id, command.body, false, now, authorize);
      case 'review.custom.delete': return this.#flashcards.edit(deviceId, command.id, command.body, true, now, authorize);
      case 'review.daily': return this.#daily.current(command.size, now);
      case 'review.daily.next': return this.#daily.next(deviceId, command.body, now, authorize);
      case 'review.daily.action': return this.#daily.action(deviceId, command.body, now, authorize);
      case 'review.export': return exportReview(this.#s, command.entity, command.cursor, command.limit, command.expectedRev);
      case 'kindle.status': return this.#kindle.status();
      case 'kindle.import': return this.#kindle.import(deviceId, command.body, now, authorize);
      case 'obsidian.flashcards.import': return this.#flashcards.importObsidian(deviceId, command.body, now, authorize);
      case 'kindle.books': return this.#kindle.books(command.query);
      case 'kindle.highlights': return this.#kindle.highlights(command.query);
      case 'kindle.book.update': return this.#kindle.updateBook(command.id, command.body, now);
      case 'kindle.highlight.update': return this.#kindle.updateHighlight(command.id, command.body, now);
    }
  }
}
