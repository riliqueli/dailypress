import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CustomCardSource,
  DailyReviewAction,
  DailyReviewItem,
  DailyReviewResponse,
  FlashcardQueueItem,
  FlashcardQueueResponse,
  KindleBook,
  KindleHighlight,
  KindleSourceOrigin,
  ReviewExportEntity,
  ReviewStatus,
  ReviewSummaryResponse,
  SrsRating,
} from '@daily-reader/contract';
import { api, ApiClientError } from '../lib/api.ts';
import { createUlid } from '../lib/ulid.ts';
import { detectSpeakLang, isTtsSupported, speakOneShot } from '../lib/tts.ts';

type ReviewTab = 'flashcards' | 'daily' | 'kindle';

interface ReviewViewProps {
  onBack: () => void;
  onOpenDoc: (docId: string) => void;
}

const NEW_LIMIT_OPTIONS = [10, 20, 30, 50, 100];

const STATUS_LABELS: Record<ReviewStatus, string> = {
  active: '活跃',
  favorite: '已收藏',
  less: '减少出现',
  discarded: '已移出',
};

const PHASE_LABELS: Record<string, string> = {
  new: '新卡',
  learning: '学习中',
  review: '复习中',
  suspended: '已暂停',
};

const SOURCE_FILTERS: Array<{ value: KindleSourceOrigin | ''; label: string }> = [
  { value: '', label: '全部' },
  { value: 'kindle_clippings', label: 'Kindle' },
  { value: 'web_clipping', label: '网页划线' },
  { value: 'readest_import', label: 'Readest' },
];

function originLabel(origin?: KindleSourceOrigin | null): string {
  if (origin === 'web_clipping') return '网页划线';
  if (origin === 'readest_import') return 'Readest 书摘';
  return 'Kindle 书摘';
}

function originDeck(origin?: KindleSourceOrigin | null): string {
  if (origin === 'web_clipping') return '网页划线';
  if (origin === 'readest_import') return 'Readest';
  return 'Kindle';
}

function originBadgeClass(origin?: KindleSourceOrigin | null): string {
  if (origin === 'web_clipping') return 'web';
  return 'doc';
}

function safeExternalUrl(url?: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed : null;
}

export const ReviewView: React.FC<ReviewViewProps> = ({ onBack, onOpenDoc }) => {
  const [tab, setTab] = useState<ReviewTab>('flashcards');
  const [summary, setSummary] = useState<ReviewSummaryResponse | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // ---------- Tab 1: 闪卡队列 ----------
  const [selectedDeck, setSelectedDeck] = useState<string>('all');
  const [queue, setQueue] = useState<FlashcardQueueResponse | null>(null);
  const [queueLoading, setQueueLoading] = useState(false);
  const [catalogWarming, setCatalogWarming] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [ratingBusy, setRatingBusy] = useState(false);

  // ---------- 自定义卡 / 一键转闪卡弹窗 ----------
  const [cardModalOpen, setCardModalOpen] = useState(false);
  const [cardSourceType, setCardSourceType] = useState<CustomCardSource>('manual');
  const [cardSourceId, setCardSourceId] = useState<string | undefined>(undefined);
  const [cardDeck, setCardDeck] = useState('Kindle');
  const [cardLang, setCardLang] = useState<'zh-CN' | 'ja-JP' | 'en-US'>('zh-CN');
  const [cardFront, setCardFront] = useState('');
  const [cardBack, setCardBack] = useState('');
  const [cardExtra, setCardExtra] = useState('');
  const [cardSaving, setCardSaving] = useState(false);
  const [cardModalErr, setCardModalErr] = useState<string | null>(null);

  // ---------- Tab 2: 每日回顾 ----------
  const [daily, setDaily] = useState<DailyReviewResponse | null>(null);
  const [dailyLoading, setDailyLoading] = useState(false);
  const [dailyBusyId, setDailyBusyId] = useState<string | null>(null);
  const [nextBatchBusy, setNextBatchBusy] = useState(false);

  // ---------- Tab 3: 私人摘录库（Kindle / Readest / 网页划线） ----------
  const [books, setBooks] = useState<KindleBook[]>([]);
  const [booksCursor, setBooksCursor] = useState<string | null>(null);
  const [booksLoading, setBooksLoading] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<KindleSourceOrigin | ''>('');
  const [selectedBookId, setSelectedBookId] = useState<string>('');
  const [hlQuery, setHlQuery] = useState('');
  const [hlStatusFilter, setHlStatusFilter] = useState<ReviewStatus | ''>('');
  const [highlights, setHighlights] = useState<KindleHighlight[]>([]);
  const [hlCursor, setHlCursor] = useState<string | null>(null);
  const [hlLoading, setHlLoading] = useState(false);

  const [renamingBook, setRenamingBook] = useState<KindleBook | null>(null);
  const [renameText, setRenameText] = useState('');
  const [editingHl, setEditingHl] = useState<KindleHighlight | null>(null);
  const [editingHlNote, setEditingHlNote] = useState('');
  const [exporting, setExporting] = useState(false);

  const ttsSupported = useMemo(() => isTtsSupported(), []);
  const warmTimerRef = useRef<number | null>(null);

  const loadSummary = useCallback(async () => {
    try {
      const s = await api.reviewSummary();
      setSummary(s);
      setCatalogWarming(!s.catalogReady);
      return s;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载复习统计失败');
      return null;
    }
  }, []);

  const loadQueue = useCallback(async (deck = selectedDeck) => {
    setQueueLoading(true);
    setErrorMsg(null);
    try {
      const q = await api.flashcardQueue({ deck, limit: 30 });
      setQueue(q);
      setRevealed(false);
      setCatalogWarming(false);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'PROJECTION_NOT_READY') {
        setCatalogWarming(true);
      } else {
        setErrorMsg(err instanceof Error ? err.message : '加载闪卡队列失败');
      }
    } finally {
      setQueueLoading(false);
    }
  }, [selectedDeck]);

  const loadDaily = useCallback(async () => {
    setDailyLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.dailyReview(8);
      setDaily(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载每日回顾失败');
    } finally {
      setDailyLoading(false);
    }
  }, []);

  const loadBooks = useCallback(async (cursor?: string | null, originOverride?: KindleSourceOrigin | '') => {
    setBooksLoading(true);
    try {
      const origin = originOverride !== undefined ? originOverride : sourceFilter;
      const res = await api.kindleBooks({
        sourceOrigin: origin || undefined,
        cursor: cursor || undefined,
        limit: 40,
      });
      setBooks((prev) => (cursor ? [...prev, ...res.items] : res.items));
      setBooksCursor(res.nextCursor);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载摘录来源失败');
    } finally {
      setBooksLoading(false);
    }
  }, [sourceFilter]);

  const loadHighlights = useCallback(async (opts?: { bookId?: string; q?: string; status?: ReviewStatus | ''; sourceOrigin?: KindleSourceOrigin | ''; cursor?: string | null }) => {
    setHlLoading(true);
    try {
      const bid = opts?.bookId !== undefined ? opts.bookId : selectedBookId;
      const q = opts?.q !== undefined ? opts.q : hlQuery;
      const st = opts?.status !== undefined ? opts.status : hlStatusFilter;
      const origin = opts?.sourceOrigin !== undefined ? opts.sourceOrigin : sourceFilter;
      const cur = opts?.cursor || undefined;
      const res = await api.kindleHighlights({
        sourceOrigin: origin || undefined,
        bookId: bid || undefined,
        q: q.trim() || undefined,
        status: st || undefined,
        cursor: cur,
        limit: 30,
      });
      setHighlights((prev) => (cur ? [...prev, ...res.items] : res.items));
      setHlCursor(res.nextCursor);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载划线失败');
    } finally {
      setHlLoading(false);
    }
  }, [selectedBookId, hlQuery, hlStatusFilter, sourceFilter]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    if (tab === 'flashcards') void loadQueue(selectedDeck);
    else if (tab === 'daily') void loadDaily();
    else if (tab === 'kindle') {
      if (books.length === 0) void loadBooks(null);
      void loadHighlights({ cursor: null });
    }
  }, [tab, selectedDeck]); // eslint-disable-line react-hooks/exhaustive-deps

  // 若云端正在分段回填《学习日报》闪卡，自动每 2.2s 刷新直到就绪
  useEffect(() => {
    if (!catalogWarming) {
      if (warmTimerRef.current !== null) {
        window.clearTimeout(warmTimerRef.current);
        warmTimerRef.current = null;
      }
      return;
    }
    warmTimerRef.current = window.setTimeout(async () => {
      const s = await loadSummary();
      if (s?.catalogReady && tab === 'flashcards') {
        await loadQueue(selectedDeck);
      }
    }, 2200);
    return () => {
      if (warmTimerRef.current !== null) {
        window.clearTimeout(warmTimerRef.current);
        warmTimerRef.current = null;
      }
    };
  }, [catalogWarming, loadSummary, loadQueue, selectedDeck, tab]);

  const currentCard: FlashcardQueueItem | null = queue?.items[0] ?? null;

  const handleRate = useCallback(async (rating: SrsRating) => {
    if (!currentCard || ratingBusy) return;
    setRatingBusy(true);
    setErrorMsg(null);
    try {
      const res = await api.rateFlashcard({
        opId: createUlid(),
        cardId: currentCard.cardId,
        cardRev: currentCard.cardRev,
        baseSrsRev: currentCard.srsState.rev,
        rating,
      });
      setRevealed(false);
      setQueue((prev) => {
        if (!prev) return prev;
        const rest = prev.items.slice(1);
        return {
          ...prev,
          dueTotal: res.dueTotal,
          newReviewedToday: res.newReviewedToday,
          newRemainingTotal: res.newRemainingTotal,
          items: rest,
        };
      });
      if (rating === 'suspend') {
        setBannerMsg('已暂停此卡片（后续不再推送）。');
      }
      void loadSummary();
      // 若前端剩余不足 2 张且后端还有更多，自动续拉
      if (queue && queue.items.length <= 2 && queue.hasMore) {
        void loadQueue(selectedDeck);
      }
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 409 || err.code === 'PROJECTION_NOT_READY')) {
        setBannerMsg('队列状态已在其他端更新，正在为您刷新最新卡片…');
        await loadQueue(selectedDeck);
        await loadSummary();
      } else {
        setErrorMsg(err instanceof Error ? err.message : '评分提交失败，请重试');
      }
    } finally {
      setRatingBusy(false);
    }
  }, [currentCard, ratingBusy, loadSummary, loadQueue, queue, selectedDeck]);

  const handleDeleteCurrentCustomCard = useCallback(async () => {
    if (!currentCard || currentCard.sourceType === 'study') return;
    if (!window.confirm('确认删除这张自定义闪卡？')) return;
    setRatingBusy(true);
    try {
      await api.deleteCustomCard(currentCard.cardId, {
        opId: createUlid(),
        baseRev: Math.max(1, currentCard.srsState.rev || 1),
      });
      setBannerMsg('自定义闪卡已删除。');
      await loadQueue(selectedDeck);
      await loadSummary();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除失败');
    } finally {
      setRatingBusy(false);
    }
  }, [currentCard, loadQueue, loadSummary, selectedDeck]);

  // 桌面快捷键：Space 翻面，1/2/3/4 打分
  useEffect(() => {
    if (tab !== 'flashcards' || !currentCard || cardModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (!revealed) setRevealed(true);
      } else if (revealed && !ratingBusy) {
        if (e.key === '1') void handleRate(1);
        else if (e.key === '2') void handleRate(2);
        else if (e.key === '3') void handleRate(3);
        else if (e.key === '4') void handleRate(4);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tab, currentCard, revealed, ratingBusy, cardModalOpen, handleRate]);

  async function handleChangeNewLimit(limit: number) {
    try {
      await api.updateReviewSettings({ dailyNewLimit: limit });
      setBannerMsg(`已将每日新卡配额调整为 ${limit} 张。`);
      await loadSummary();
      await loadQueue(selectedDeck);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新配额失败');
    }
  }

  function openCreateCardModal(preset?: {
    sourceType: CustomCardSource;
    sourceId?: string;
    deck: string;
    front: string;
    back: string;
    extra?: string;
  }) {
    setCardSourceType(preset?.sourceType ?? 'manual');
    setCardSourceId(preset?.sourceId);
    setCardDeck(preset?.deck ?? '手写卡');
    setCardFront(preset?.front ?? '');
    setCardBack(preset?.back ?? '');
    setCardExtra(preset?.extra ?? '');
    setCardLang(detectSpeakLang(preset?.back || preset?.front || ''));
    setCardModalErr(null);
    setCardModalOpen(true);
  }

  async function handleSubmitCustomCard(e: React.FormEvent) {
    e.preventDefault();
    if (!cardFront.trim() || !cardBack.trim()) {
      setCardModalErr('请填写卡片正面问题与背面答案。');
      return;
    }
    setCardSaving(true);
    setCardModalErr(null);
    try {
      await api.createCustomCard({
        opId: createUlid(),
        sourceType: cardSourceType,
        ...(cardSourceType !== 'manual' && cardSourceId ? { sourceId: cardSourceId } : {}),
        deck: cardDeck.trim() || '手写卡',
        lang: cardLang,
        front: cardFront.trim(),
        back: cardBack.trim(),
        extra: cardExtra.trim() || null,
      });
      setCardModalOpen(false);
      setBannerMsg('已成功加入闪卡库（三端自动同步）。');
      await loadSummary();
      if (tab === 'daily') await loadDaily();
      if (tab === 'flashcards') await loadQueue(selectedDeck);
    } catch (err) {
      setCardModalErr(err instanceof Error ? err.message : '创建闪卡失败');
    } finally {
      setCardSaving(false);
    }
  }

  async function handleDailyAction(item: DailyReviewItem, action: DailyReviewAction) {
    if (!daily || dailyBusyId) return;
    setDailyBusyId(item.itemId);
    setErrorMsg(null);
    try {
      const updated = await api.actDailyReview({
        opId: createUlid(),
        localDate: daily.localDate,
        batchNo: daily.batchNo,
        itemType: item.itemType,
        itemId: item.itemId,
        action,
        expectedRev: Math.max(1, item.rev),
      });
      setDaily(updated);
      void loadSummary();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setBannerMsg('该条回顾状态已在其他端更新，已自动刷新。');
        await loadDaily();
      } else {
        setErrorMsg(err instanceof Error ? err.message : '提交回顾动作失败');
      }
    } finally {
      setDailyBusyId(null);
    }
  }

  async function handleNextDailyBatch() {
    if (!daily || nextBatchBusy) return;
    setNextBatchBusy(true);
    setErrorMsg(null);
    try {
      const next = await api.nextDailyReviewBatch({
        opId: createUlid(),
        localDate: daily.localDate,
        expectedBatchNo: daily.batchNo,
        size: 8,
      });
      setDaily(next);
      void loadSummary();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '生成下一组失败');
    } finally {
      setNextBatchBusy(false);
    }
  }

  async function handleRenameBookSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!renamingBook || !renameText.trim()) return;
    try {
      const updated = await api.updateKindleBook(renamingBook.bookId, {
        displayTitle: renameText.trim(),
        baseRev: renamingBook.rev,
      });
      setBooks((prev) => prev.map((b) => (b.bookId === updated.bookId ? updated : b)));
      setRenamingBook(null);
      setBannerMsg(`书名已更新为《${updated.displayTitle}》。`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '书名保存失败');
    }
  }

  async function handleUpdateHighlightNote(hl: KindleHighlight) {
    try {
      const updated = await api.updateKindleHighlight(hl.highlightId, {
        note: editingHlNote,
        baseRev: hl.rev,
      });
      setHighlights((prev) => prev.map((x) => (x.highlightId === updated.highlightId ? updated : x)));
      setEditingHl(null);
      setBannerMsg('划线笔记已保存。');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存笔记失败');
    }
  }

  async function handleQuickHighlightStatus(hl: KindleHighlight, reviewStatus: ReviewStatus) {
    try {
      const updated = await api.updateKindleHighlight(hl.highlightId, {
        reviewStatus,
        baseRev: hl.rev,
      });
      setHighlights((prev) => prev.map((x) => (x.highlightId === updated.highlightId ? updated : x)));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新状态失败');
    }
  }

  async function handleExportReviewBackup() {
    if (exporting) return;
    setExporting(true);
    setErrorMsg(null);
    try {
      const entities: ReviewExportEntity[] = ['books', 'highlights', 'srs', 'custom_cards'];
      const dump: Record<string, unknown[]> = {};
      let pinRev: number | undefined;
      for (const ent of entities) {
        const list: unknown[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 200; page++) {
          const res = await api.reviewExport(ent, cursor, 100, pinRev);
          if (pinRev === undefined) pinRev = res.reviewDataRev;
          list.push(...res.items);
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        }
        dump[ent] = list;
      }
      const blob = new Blob(
        [JSON.stringify({ exportedAt: new Date().toISOString(), reviewDataRev: pinRev ?? 0, ...dump }, null, 2)],
        { type: 'application/json;charset=utf-8' }
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dailypress-review-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setBannerMsg('已导出私有复习与 Kindle 书库完整 JSON 备份。');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '导出备份失败');
    } finally {
      setExporting(false);
    }
  }

  const bookMap = useMemo(() => new Map(books.map((b) => [b.bookId, b])), [books]);

  return (
    <div className="dp-review-shell">
      <div className="dp-reader-topbar">
        <div className="dp-reader-ribbon-left">
          <button type="button" className="dp-btn" onClick={onBack}>← 头版</button>
          <span className="dp-review-heading">研习与回顾副刊</span>
        </div>
        <div className="dp-reader-ribbon-right">
          <button type="button" className="dp-btn" onClick={() => openCreateCardModal()}>
            + 新建闪卡
          </button>
        </div>
      </div>

      <div className="dp-review-container">
        {/* 汇总指标栏 */}
        <section className="dp-review-stats">
          <div className="dp-stat-box">
            <span className="dp-stat-label">今日待复习</span>
            <strong className="dp-stat-val">{summary?.dueCount ?? '—'}</strong>
          </div>
          <div className="dp-stat-box">
            <span className="dp-stat-label">今日新卡进度</span>
            <strong className="dp-stat-val">
              {summary ? `${summary.newReviewedToday} / ${summary.dailyNewLimit}` : '—'}
            </strong>
          </div>
          <div className="dp-stat-box">
            <span className="dp-stat-label">连续打卡</span>
            <strong className="dp-stat-val">{summary ? `${summary.streakDays} 天` : '—'}</strong>
          </div>
          <div className="dp-stat-box">
            <span className="dp-stat-label">今日摘录回顾</span>
            <strong className="dp-stat-val">
              {summary ? `${summary.todayDone} / ${summary.todayTotal || 8}` : '—'}
            </strong>
          </div>
          <div className="dp-stat-box">
            <span className="dp-stat-label">私人摘录库</span>
            <strong className="dp-stat-val">
              {summary ? `${summary.bookCount} 源 · ${summary.highlightCount} 条` : '—'}
            </strong>
          </div>
        </section>

        {/* 子模块切换 */}
        <div className="dp-review-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'flashcards'}
            className={`dp-review-tab ${tab === 'flashcards' ? 'active' : ''}`}
            onClick={() => setTab('flashcards')}
          >
            🃏 每日闪卡 {summary ? `(${summary.dueCount + summary.newAvailableToday})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'daily'}
            className={`dp-review-tab ${tab === 'daily' ? 'active' : ''}`}
            onClick={() => setTab('daily')}
          >
            📖 每日回顾 {summary && summary.todayTotal > 0 ? `(${summary.todayDone}/${summary.todayTotal})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'kindle'}
            className={`dp-review-tab ${tab === 'kindle' ? 'active' : ''}`}
            onClick={() => setTab('kindle')}
          >
            📚 私人摘录库 {summary ? `(${summary.bookCount})` : ''}
          </button>
        </div>

        {catalogWarming && (
          <div className="dp-review-notice">
            正在为《学习日报》卡片建立云端闪卡索引（首次上线自动分段回填，约数秒后自动就绪）…
          </div>
        )}

        {bannerMsg && (
          <div className="dp-toast-bar" style={{ marginBottom: 12 }}>
            <span>{bannerMsg}</span>
            <button type="button" className="dp-btn dp-btn-ghost" onClick={() => setBannerMsg(null)}>关闭</button>
          </div>
        )}
        {errorMsg && <div className="dp-alert">{errorMsg}</div>}

        {/* ================= TAB 1: 每日闪卡 ================= */}
        {tab === 'flashcards' && (
          <div className="dp-flashcard-workspace">
            <div className="dp-deck-toolbar">
              <div className="dp-deck-pills">
                <button
                  type="button"
                  className={`dp-btn ${selectedDeck === 'all' ? 'dp-btn-primary' : ''}`}
                  onClick={() => setSelectedDeck('all')}
                >
                  全部科目 ({(summary?.totalStudyCards ?? 0) + (summary?.totalCustomCards ?? 0)})
                </button>
                {(summary?.byDeck ?? []).map((d) => (
                  <button
                    key={d.deck}
                    type="button"
                    className={`dp-btn ${selectedDeck === d.deck ? 'dp-btn-primary' : ''}`}
                    onClick={() => setSelectedDeck(d.deck)}
                  >
                    {d.deck} ({d.due + d.newCount}/{d.total})
                  </button>
                ))}
              </div>
              <div className="dp-quota-bar">
                <span>每日新卡上限：</span>
                {NEW_LIMIT_OPTIONS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`dp-btn ${summary?.dailyNewLimit === n ? 'dp-btn-active' : ''}`}
                    onClick={() => handleChangeNewLimit(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            {queueLoading && !currentCard ? (
              <div className="dp-empty">正在调取今日卡片队列…</div>
            ) : !currentCard ? (
              <div className="dp-fc-done-card">
                <div className="dp-col-kicker">DAILY QUOTA COMPLETE</div>
                <h3>今日闪卡已全部刷完</h3>
                <p>
                  今日已学新卡 {queue?.newReviewedToday ?? summary?.newReviewedToday ?? 0} 张，
                  到期复习 0 张。保持节奏比一次突击更有效；如需加练可调高上方「每日新卡上限」。
                </p>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 14 }}>
                  <button type="button" className="dp-btn dp-btn-primary" onClick={() => setTab('daily')}>
                    去刷今日书摘回顾 →
                  </button>
                  <button type="button" className="dp-btn" onClick={() => void loadQueue(selectedDeck)}>
                    ↻ 刷新队列
                  </button>
                </div>
              </div>
            ) : (
              <article className="dp-fc-card">
                <div className="dp-fc-card-head">
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className="dp-fc-deck-badge">{currentCard.deck}</span>
                    {currentCard.sourceType === 'obsidian' && (
                      <span className="dp-fc-phase-badge">Obsidian 私有卡</span>
                    )}
                    <span className="dp-fc-phase-badge">{PHASE_LABELS[currentCard.srsState.state] ?? currentCard.srsState.state}</span>
                    <span className="dp-fc-counter">
                      本批剩余 {queue?.items.length ?? 0} 张（待复习 {queue?.dueTotal ?? 0} · 剩余新卡 {queue?.newRemainingTotal ?? 0}）
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="dp-btn"
                      disabled={ratingBusy}
                      onClick={() => void handleRate('suspend')}
                      title="暂停此卡片不再出现"
                    >
                      暂停此卡
                    </button>
                    {currentCard.sourceType !== 'study' && (
                      <button
                        type="button"
                        className="dp-btn dp-btn-danger"
                        disabled={ratingBusy}
                        onClick={handleDeleteCurrentCustomCard}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>

                {/* 正面 */}
                <div className="dp-fc-front">
                  <div className="dp-fc-front-text">{currentCard.front}</div>
                  {ttsSupported && (
                    <button
                      type="button"
                      className="dp-btn dp-fc-speak-btn"
                      onClick={() =>
                        speakOneShot(
                          currentCard.front,
                          currentCard.lang === 'ja-JP' ? 'ja-JP' : detectSpeakLang(currentCard.front),
                          currentCard.lang === 'ja-JP' ? 0.92 : 1.05
                        )
                      }
                    >
                      🔊 {currentCard.lang === 'ja-JP' ? '听日语发音' : '朗读题目'}
                    </button>
                  )}
                </div>

                {/* 翻面区 */}
                {!revealed ? (
                  <div className="dp-fc-reveal-wrap">
                    <button
                      type="button"
                      className="dp-btn dp-btn-primary dp-fc-reveal-btn"
                      onClick={() => setRevealed(true)}
                    >
                      显示答案（Space）
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="dp-fc-back">
                      <div className="dp-col-kicker" style={{ marginBottom: 6 }}>ANSWER · 解析</div>
                      <div className="dp-fc-back-text">{currentCard.back}</div>

                      {currentCard.extra && (
                        <div className="dp-fc-extra">
                          <span>{currentCard.extra}</span>
                          {ttsSupported && currentCard.lang === 'ja-JP' && (
                            <button
                              type="button"
                              className="dp-btn"
                              style={{ marginLeft: 8 }}
                              onClick={() => speakOneShot(currentCard.extra!, 'ja-JP', 0.92)}
                            >
                              🔊 读例句
                            </button>
                          )}
                        </div>
                      )}

                      {currentCard.docId && (
                        <div className="dp-fc-source-row">
                          <button
                            type="button"
                            className="dp-link-inline"
                            onClick={() => onOpenDoc(currentCard.docId!)}
                          >
                            查看原讲义：《{currentCard.docTitle || '学习日报卡片'}》 →
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="dp-fc-rate-grid">
                      <button
                        type="button"
                        className="dp-fc-rate-btn rate-again"
                        disabled={ratingBusy}
                        onClick={() => void handleRate(1)}
                      >
                        <strong>1 · 重来</strong>
                        <span>10 分钟内重学</span>
                      </button>
                      <button
                        type="button"
                        className="dp-fc-rate-btn rate-hard"
                        disabled={ratingBusy}
                        onClick={() => void handleRate(2)}
                      >
                        <strong>2 · 困难</strong>
                        <span>缩短间隔</span>
                      </button>
                      <button
                        type="button"
                        className="dp-fc-rate-btn rate-good"
                        disabled={ratingBusy}
                        onClick={() => void handleRate(3)}
                      >
                        <strong>3 · 良好</strong>
                        <span>标准记忆曲线</span>
                      </button>
                      <button
                        type="button"
                        className="dp-fc-rate-btn rate-easy"
                        disabled={ratingBusy}
                        onClick={() => void handleRate(4)}
                      >
                        <strong>4 · 简单</strong>
                        <span>拉长间隔</span>
                      </button>
                    </div>
                  </>
                )}
              </article>
            )}
          </div>
        )}

        {/* ================= TAB 2: 每日回顾（Readwise Daily Review 平替） ================= */}
        {tab === 'daily' && (
          <div className="dp-daily-workspace">
            <div className="dp-daily-bar">
              <div>
                <strong>{daily ? `${daily.localDate} · 第 ${daily.batchNo} 组每日精选` : '今日书摘与批注回顾'}</strong>
                {daily && (
                  <span style={{ marginLeft: 10, fontSize: 12, color: 'var(--ink-secondary)' }}>
                    已处理 {daily.items.filter((i) => i.status === 'done').length} / {daily.items.length} 条
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="dp-btn dp-btn-primary"
                  disabled={nextBatchBusy || daily?.exhausted}
                  onClick={handleNextDailyBatch}
                >
                  {nextBatchBusy ? '抽选中…' : daily?.exhausted ? '今日池已阅毕' : '换下一组 →'}
                </button>
              </div>
            </div>

            {dailyLoading && !daily ? (
              <div className="dp-empty">正在抽取今日书摘与日报批注…</div>
            ) : !daily || daily.items.length === 0 ? (
              <div className="dp-fc-done-card">
                <div className="dp-col-kicker">DAILY REVIEW EMPTY</div>
                <h3>尚无可回顾的书摘或日报批注</h3>
                <p>
                  你可以：① 在日报文章中划选重点写批注；② 在主力 Windows 上运行{' '}
                  <code>tools\kindle_sync\kindle_sync.ps1 --source-readwise --push</code>（或连接 Kindle 导入全部 198 本书），
                  这里每天就会自动为你混排精选回顾。
                </p>
              </div>
            ) : (
              <div className="dp-daily-list">
                {daily.items.map((item) => {
                  const busy = dailyBusyId === item.itemId;
                  const done = item.status === 'done';
                  const unavail = item.status === 'unavailable';
                  const extUrl = safeExternalUrl(item.sourceUrl);
                  return (
                    <article
                      key={`${item.itemType}:${item.itemId}`}
                      className={`dp-daily-card ${done ? 'is-done' : ''}`}
                    >
                      <div className="dp-daily-card-head">
                        <span className={`dp-kind-badge ${item.itemType === 'kindle' ? originBadgeClass(item.sourceOrigin) : 'hl'}`}>
                          {item.itemType === 'kindle' ? originLabel(item.sourceOrigin) : '日报批注'}
                        </span>
                        {item.itemType === 'kindle' ? (
                          <>
                            <span className="dp-daily-source">《{item.bookTitle || '未命名来源'}》</span>
                            {extUrl && (
                              <a
                                href={extUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="dp-link-inline"
                                style={{ fontSize: 12 }}
                              >
                                原文链接 ↗
                              </a>
                            )}
                          </>
                        ) : item.docId ? (
                          <button
                            type="button"
                            className="dp-link-inline"
                            onClick={() => onOpenDoc(item.docId!)}
                          >
                            《{item.docTitle || '查看原日报'}》 →
                          </button>
                        ) : null}
                        {done && item.action && (
                          <span className="dp-daily-acted-pill">
                            已选：{item.action === 'keep' ? '保留已阅' : item.action === 'favorite' ? '收藏置顶' : item.action === 'less' ? '减少出现' : '已移出'}
                          </span>
                        )}
                      </div>

                      {unavail ? (
                        <div className="dp-daily-quote" style={{ opacity: 0.6 }}>（原条目已被移除或归档）</div>
                      ) : (
                        <>
                          {item.text && <blockquote className="dp-daily-quote">{item.text}</blockquote>}
                          {item.note && <div className="dp-daily-note">批注：{item.note}</div>}
                        </>
                      )}

                      {!unavail && (
                        <div className="dp-daily-actions">
                          {ttsSupported && item.text && (
                            <button
                              type="button"
                              className="dp-btn"
                              onClick={() => speakOneShot(item.text!, detectSpeakLang(item.text!), 1.05)}
                            >
                              🔊 朗读
                            </button>
                          )}
                          <button
                            type="button"
                            className={`dp-btn ${item.action === 'keep' ? 'dp-btn-active' : 'dp-btn-primary'}`}
                            disabled={busy}
                            onClick={() => void handleDailyAction(item, 'keep')}
                          >
                            ✓ 保留已阅
                          </button>
                          <button
                            type="button"
                            className={`dp-btn ${item.action === 'favorite' ? 'dp-btn-active' : ''}`}
                            disabled={busy}
                            onClick={() => void handleDailyAction(item, 'favorite')}
                          >
                            ★ 收藏置顶
                          </button>
                          <button
                            type="button"
                            className={`dp-btn ${item.action === 'less' ? 'dp-btn-active' : ''}`}
                            disabled={busy}
                            onClick={() => void handleDailyAction(item, 'less')}
                          >
                            ↓ 减少出现
                          </button>
                          <button
                            type="button"
                            className="dp-btn dp-btn-danger"
                            disabled={busy}
                            onClick={() => void handleDailyAction(item, 'discard')}
                          >
                            ✕ 移出回顾
                          </button>
                          {item.customCardId ? (
                            <span className="dp-daily-acted-pill">✓ 已入闪卡</span>
                          ) : (
                            <button
                              type="button"
                              className="dp-btn"
                              onClick={() =>
                                openCreateCardModal({
                                  sourceType: item.itemType,
                                  sourceId: item.itemId,
                                  deck: item.itemType === 'kindle' ? originDeck(item.sourceOrigin) : '日报批注',
                                  front:
                                    item.itemType === 'kindle'
                                      ? `《${item.bookTitle || (item.sourceOrigin === 'web_clipping' ? '网页摘录' : '书摘')}》中这段论述的核心是什么？`
                                      : `《${item.docTitle || '日报'}》这条批注的关键要点是什么？`,
                                  back: item.text || item.note || '',
                                  extra: item.note || undefined,
                                })
                              }
                            >
                              🃏 转为闪卡
                            </button>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ================= TAB 3: 私人摘录库（Kindle / Readest / 网页划线） ================= */}
        {tab === 'kindle' && (
          <div className="dp-kindle-workspace">
            <aside className="dp-kindle-books-pane">
              <div className="dp-col-kicker" style={{ marginBottom: 6 }}>
                PRIVATE LIBRARY · {sourceFilter ? `${books.length} 项` : `${summary?.bookCount ?? books.length} 源`}
              </div>
              <div className="dp-source-filter-row">
                {SOURCE_FILTERS.map((sf) => (
                  <button
                    key={sf.value || 'all'}
                    type="button"
                    className={`dp-btn ${sourceFilter === sf.value ? 'dp-btn-primary' : ''}`}
                    style={{ fontSize: 11.5, padding: '3px 8px' }}
                    onClick={() => {
                      setSourceFilter(sf.value);
                      setSelectedBookId('');
                      void loadBooks(null, sf.value);
                      void loadHighlights({ bookId: '', sourceOrigin: sf.value, cursor: null });
                    }}
                  >
                    {sf.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`dp-book-item ${selectedBookId === '' ? 'active' : ''}`}
                onClick={() => {
                  setSelectedBookId('');
                  void loadHighlights({ bookId: '', cursor: null });
                }}
              >
                <strong>{sourceFilter ? `全部${SOURCE_FILTERS.find((x) => x.value === sourceFilter)?.label ?? ''}划线` : '全部书籍与网页划线'}</strong>
                <span>{sourceFilter ? '按当前来源筛选' : `${summary?.highlightCount ?? 0} 条`}</span>
              </button>
              {books.map((b) => (
                <div key={b.bookId} className={`dp-book-item-wrap ${selectedBookId === b.bookId ? 'active' : ''}`}>
                  <button
                    type="button"
                    className="dp-book-item-main"
                    onClick={() => {
                      setSelectedBookId(b.bookId);
                      void loadHighlights({ bookId: b.bookId, cursor: null });
                    }}
                  >
                    <strong>{b.displayTitle}</strong>
                    <span>
                      {b.sourceOrigin === 'web_clipping' ? '网页 · ' : b.sourceOrigin === 'readest_import' ? 'Readest · ' : ''}
                      {b.author ? `${b.author} · ` : ''}{b.highlightCount} 条
                    </span>
                  </button>
                  <button
                    type="button"
                    className="dp-btn dp-btn-ghost"
                    style={{ fontSize: 11, padding: '2px 6px' }}
                    title="重命名显示标题"
                    onClick={() => {
                      setRenamingBook(b);
                      setRenameText(b.displayTitle);
                    }}
                  >
                    ✎
                  </button>
                </div>
              ))}
              {booksCursor && (
                <button
                  type="button"
                  className="dp-btn"
                  style={{ width: '100%', marginTop: 8 }}
                  disabled={booksLoading}
                  onClick={() => void loadBooks(booksCursor)}
                >
                  {booksLoading ? '加载中…' : '加载更多来源'}
                </button>
              )}
              <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--rule-hairline)' }}>
                <button
                  type="button"
                  className="dp-btn"
                  style={{ width: '100%' }}
                  disabled={exporting}
                  onClick={handleExportReviewBackup}
                >
                  {exporting ? '正在打包备份…' : '⬇ 导出复习与书库 JSON 备份'}
                </button>
              </div>
            </aside>

            <section className="dp-kindle-hl-pane">
              <form
                className="dp-kindle-filter-bar"
                onSubmit={(e) => {
                  e.preventDefault();
                  void loadHighlights({ cursor: null });
                }}
              >
                <input
                  className="dp-input"
                  placeholder="搜索划线正文或笔记…"
                  value={hlQuery}
                  onChange={(e) => setHlQuery(e.target.value)}
                />
                <select
                  className="dp-input"
                  style={{ width: 'auto', minWidth: 108 }}
                  value={hlStatusFilter}
                  onChange={(e) => {
                    const next = e.target.value as ReviewStatus | '';
                    setHlStatusFilter(next);
                    void loadHighlights({ status: next, cursor: null });
                  }}
                >
                  <option value="">全部状态</option>
                  <option value="active">活跃</option>
                  <option value="favorite">已收藏</option>
                  <option value="less">减少出现</option>
                  <option value="discarded">已移出</option>
                </select>
                <button type="submit" className="dp-btn dp-btn-primary">检索</button>
              </form>

              {hlLoading && highlights.length === 0 ? (
                <div className="dp-empty">正在检索 Kindle 划线…</div>
              ) : highlights.length === 0 ? (
                <div className="dp-empty">
                  暂无匹配的 Kindle 划线。在主力 Windows 运行 <code>kindle_sync.ps1 --push</code> 即可一键同步全量书库。
                </div>
              ) : (
                <div className="dp-daily-list">
                  {highlights.map((hl) => {
                    const book = bookMap.get(hl.bookId);
                    const isEditing = editingHl?.highlightId === hl.highlightId;
                    const extUrl = safeExternalUrl(hl.sourceUrl);
                    return (
                      <article key={hl.highlightId} className="dp-daily-card">
                        <div className="dp-daily-card-head">
                          <span className={`dp-kind-badge ${originBadgeClass(hl.sourceOrigin)}`}>
                            {originLabel(hl.sourceOrigin)}
                          </span>
                          <span className="dp-daily-source">
                            《{book?.displayTitle ?? (hl.sourceOrigin === 'web_clipping' ? '网页摘录' : '书籍摘录')}》
                          </span>
                          {extUrl ? (
                            <a
                              href={extUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="dp-link-inline"
                              style={{ fontSize: 12 }}
                            >
                              原文链接 ↗
                            </a>
                          ) : hl.location && hl.locationType !== 'url' ? (
                            <span className="dp-fc-counter">位置 {hl.location}</span>
                          ) : null}
                          <span className="dp-daily-acted-pill">{STATUS_LABELS[hl.reviewStatus]}</span>
                        </div>
                        <blockquote className="dp-daily-quote">{hl.text}</blockquote>

                        {isEditing ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
                            <textarea
                              className="dp-textarea"
                              rows={3}
                              value={editingHlNote}
                              onChange={(e) => setEditingHlNote(e.target.value)}
                              placeholder="写下你的读书笔记（留空可清空）…"
                            />
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button type="button" className="dp-btn dp-btn-primary" onClick={() => void handleUpdateHighlightNote(hl)}>
                                保存笔记
                              </button>
                              <button type="button" className="dp-btn" onClick={() => setEditingHl(null)}>取消</button>
                            </div>
                          </div>
                        ) : (
                          hl.note && <div className="dp-daily-note">笔记：{hl.note}</div>
                        )}

                        <div className="dp-daily-actions">
                          <button
                            type="button"
                            className="dp-btn"
                            onClick={() => {
                              setEditingHl(hl);
                              setEditingHlNote(hl.note);
                            }}
                          >
                            ✎ 笔记
                          </button>
                          <button
                            type="button"
                            className={`dp-btn ${hl.reviewStatus === 'favorite' ? 'dp-btn-active' : ''}`}
                            onClick={() =>
                              void handleQuickHighlightStatus(hl, hl.reviewStatus === 'favorite' ? 'active' : 'favorite')
                            }
                          >
                            {hl.reviewStatus === 'favorite' ? '★ 已收藏' : '☆ 收藏'}
                          </button>
                          <button
                            type="button"
                            className="dp-btn"
                            onClick={() =>
                              void handleQuickHighlightStatus(hl, hl.reviewStatus === 'discarded' ? 'active' : 'discarded')
                            }
                          >
                            {hl.reviewStatus === 'discarded' ? '恢复回顾' : '移出回顾'}
                          </button>
                          <button
                            type="button"
                            className="dp-btn"
                            onClick={() =>
                              openCreateCardModal({
                                sourceType: 'kindle',
                                sourceId: hl.highlightId,
                                deck: originDeck(hl.sourceOrigin),
                                front: `《${book?.displayTitle ?? (hl.sourceOrigin === 'web_clipping' ? '网页摘录' : '书摘')}》中这段论述的核心是什么？`,
                                back: hl.text,
                                extra: hl.note || undefined,
                              })
                            }
                          >
                            🃏 转为闪卡
                          </button>
                        </div>
                      </article>
                    );
                  })}
                  {hlCursor && (
                    <button
                      type="button"
                      className="dp-btn"
                      disabled={hlLoading}
                      onClick={() => void loadHighlights({ cursor: hlCursor })}
                    >
                      {hlLoading ? '加载中…' : '加载更多划线'}
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {/* 重命名 Kindle 书籍弹窗 */}
      {renamingBook && (
        <div className="dp-backdrop" onClick={() => setRenamingBook(null)}>
          <div className="dp-modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
            <div className="dp-modal-header">
              <h2>重命名书籍显示标题</h2>
              <button type="button" className="dp-btn" onClick={() => setRenamingBook(null)}>关闭</button>
            </div>
            <form className="dp-modal-body" onSubmit={handleRenameBookSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>原始文件名：{renamingBook.rawTitle}</div>
              <input
                className="dp-input"
                value={renameText}
                onChange={(e) => setRenameText(e.target.value)}
                placeholder="输入清晰易读的中文或外文书名"
                required
              />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="dp-btn" onClick={() => setRenamingBook(null)}>取消</button>
                <button type="submit" className="dp-btn dp-btn-primary">保存书名</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 创建 / 转换自定义闪卡弹窗 */}
      {cardModalOpen && (
        <div className="dp-backdrop" onClick={() => setCardModalOpen(false)}>
          <div className="dp-modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="dp-modal-header">
              <h2>{cardSourceType === 'manual' ? '新建自定义闪卡' : '一键转为间隔重复闪卡'}</h2>
              <button type="button" className="dp-btn" onClick={() => setCardModalOpen(false)}>关闭</button>
            </div>
            <form className="dp-modal-body" onSubmit={handleSubmitCustomCard} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {cardModalErr && <div className="dp-alert">{cardModalErr}</div>}
              <div style={{ display: 'flex', gap: 10 }}>
                <div style={{ flex: 1 }}>
                  <label style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>所属卡组</label>
                  <input className="dp-input" value={cardDeck} onChange={(e) => setCardDeck(e.target.value)} required />
                </div>
                <div style={{ width: 130 }}>
                  <label style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>发音语种</label>
                  <select className="dp-input" value={cardLang} onChange={(e) => setCardLang(e.target.value as 'zh-CN' | 'ja-JP' | 'en-US')}>
                    <option value="zh-CN">中文</option>
                    <option value="ja-JP">日语</option>
                    <option value="en-US">英文</option>
                  </select>
                </div>
              </div>
              <div>
                <label style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>正面（提问 / 单词 / 线索）</label>
                <textarea className="dp-textarea" rows={3} value={cardFront} onChange={(e) => setCardFront(e.target.value)} required />
              </div>
              <div>
                <label style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>背面（答案 / 书摘原文）</label>
                <textarea className="dp-textarea" rows={4} value={cardBack} onChange={(e) => setCardBack(e.target.value)} required />
              </div>
              <div>
                <label style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>补充例句或个人笔记（可选，翻面后展示）</label>
                <textarea className="dp-textarea" rows={2} value={cardExtra} onChange={(e) => setCardExtra(e.target.value)} />
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="dp-btn" onClick={() => setCardModalOpen(false)}>取消</button>
                <button type="submit" className="dp-btn dp-btn-primary" disabled={cardSaving}>
                  {cardSaving ? '保存中…' : '加入闪卡库'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
