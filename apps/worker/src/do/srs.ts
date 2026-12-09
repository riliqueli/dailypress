import type { SrsRating, SrsState } from '@daily-reader/contract';
import { DAY, iso, shanghaiDate } from '../core.ts';

export function newSrsState(cardId: string): SrsState {
  return { cardId, state: 'new', dueAt: null, intervalDays: 0, ease: 2.5, reps: 0, lapses: 0, lastReviewedAt: null, rev: 0 };
}

export function gradeSrs(state: SrsState, rating: Exclude<SrsRating, string>, now: number): SrsState {
  const reviewed = state.state === 'review';
  const easeAdjustment = rating === 1 ? -0.2 : rating === 2 ? -0.15 : rating === 4 ? 0.15 : 0;
  const ease = Math.max(1.3, Math.min(5, Math.round((state.ease + easeAdjustment) * 100) / 100));
  const prior = state.intervalDays;
  const multiplier = rating === 2 ? 1.2 : rating === 3 ? ease : ease * 1.3;
  const days = rating === 1 ? 0 : reviewed ? Math.min(36500, Math.max(prior + 1, Math.round(prior * multiplier))) : rating === 4 ? 4 : 1;
  const midnight = Date.parse(shanghaiDate(now) + 'T00:00:00+08:00');
  return { ...state, state: rating === 1 ? 'learning' : 'review',
    dueAt: iso(rating === 1 ? now + 600_000 : midnight + days * DAY),
    intervalDays: days, ease, reps: rating === 1 ? 0 : state.reps + 1,
    lapses: state.lapses + Number(reviewed && rating === 1), lastReviewedAt: iso(now), rev: state.rev + 1 };
}
