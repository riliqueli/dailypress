import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnnotationRecord,
  DocumentDetail,
  ReadStateRecord,
  TextQuoteAnchor,
} from '@daily-reader/contract';
import type { MutationResult } from '../App.tsx';
import { api, ApiClientError } from '../lib/api.ts';
import { localStore } from '../lib/localStore.ts';
import {
  applyHighlightsToProse,
  buildAnchorFromSelection,
  captureSelectionSnapshot,
  renderEditorialMarkdown,
  type SelectionSnapshot,
} from '../lib/markdown.ts';
import {
  formatBlockedReason,
  formatWritebackStatus,
  needsDeleteAttention,
} from '../lib/writebackLabels.ts';
import {
  EditorialTtsPlayer,
  formatTtsDuration,
  isTtsSupported,
  type TtsStateSnapshot,
} from '../lib/tts.ts';

const TTS_RATES = [0.85, 1.0, 1.15, 1.35, 1.6, 1.85];

const COLUMN_LABELS: Record<string, string> = {
  art: '艺术指导',
  news: '新知',
  study: '学习',
};

const SOURCE_LABELS: Record<string, string> = {
  claude: 'Claude',
  gpt: 'Codex / GPT',
  gemini: 'Gemini',
};

export type SplitPreset = 'single' | '62' | '50';

interface ReaderViewProps {
  docId: string;
  initialSideDocId?: string | null;
  readState: ReadStateRecord | undefined;
  annotations: AnnotationRecord[];
  onBack: () => void;
  onNavigateDoc: (docId: string, sideDocId?: string | null) => void;
  onToggleRead: (docId: string, nextVal: boolean) => void;
  onToggleBookmark: (docId: string, nextVal: boolean) => void;
  onUpdatePosition: (docId: string, paragraphIndex: number, contentRev: string) => void;
  onUpsertAnnotation: (args: {
    id?: string;
    docId: string;
    kind: 'highlight' | 'doc_note';
    anchor: TextQuoteAnchor | null;
    noteText: string;
    baseRev: number;
  }) => Promise<MutationResult>;
  onDeleteAnnotation: (ann: AnnotationRecord) => Promise<MutationResult>;
  onResolveConflict: (
    ann: AnnotationRecord,
    resolution: 'keep_app' | 'keep_local_as_manual' | 'abort_writeback'
  ) => Promise<MutationResult>;
  onRefreshSync: () => Promise<void>;
}

const ArticleContent: React.FC<{
  doc: DocumentDetail;
  annotations: AnnotationRecord[];
  onClickWikilink: (targetDocId: string) => void;
  onClickHighlight?: (annIds: string[]) => void;
  onAnchoredChange?: (ids: Set<string>) => void;
  onParagraphVisible?: (pIdx: number) => void;
  restoreParagraph?: number | null;
  containerRef?: React.RefObject<HTMLDivElement | null>;
  proseRefExternal?: React.RefObject<HTMLDivElement | null>;
}> = ({
  doc,
  annotations,
  onClickWikilink,
  onClickHighlight,
  onAnchoredChange,
  onParagraphVisible,
  restoreParagraph,
  containerRef,
  proseRefExternal,
}) => {
  const [html, setHtml] = useState<string>('');
  const [bannerFailed, setBannerFailed] = useState(false);
  const internalProseRef = useRef<HTMLDivElement | null>(null);
  const proseRef = proseRefExternal ?? internalProseRef;
  const restoredRef = useRef<string | null>(null);

  useEffect(() => {
    setBannerFailed(false);
    let active = true;
    renderEditorialMarkdown(doc).then((rendered) => {
      if (active) setHtml(rendered);
    });
    return () => {
      active = false;
    };
  }, [doc]);

  // 跨 Text 节点高亮所有激活的 highlight 批注（保留链接、粗体、代码与列表排版）
  useEffect(() => {
    const root = proseRef.current;
    if (!root || !html) return;
    const anchored = applyHighlightsToProse(root, annotations, doc.canonicalText.length);
    onAnchoredChange?.(anchored);
  }, [html, annotations, doc.canonicalText.length, proseRef, onAnchoredChange]);

  // 跨端续读定位恢复 & 滚动记录
  useEffect(() => {
    const root = proseRef.current;
    if (!root || !html) return;

    if (restoreParagraph && restoreParagraph > 0 && restoredRef.current !== doc.docId) {
      const target = root.querySelector(`[data-p-idx="${restoreParagraph}"]`);
      if (target) {
        restoredRef.current = doc.docId;
        target.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    }

    if (!onParagraphVisible) return;
    let debounce: number | undefined;
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .map((e) => Number((e.target as HTMLElement).dataset.pIdx))
          .filter((n) => Number.isFinite(n));
        if (visible.length === 0) return;
        const topIdx = Math.min(...visible);
        window.clearTimeout(debounce);
        debounce = window.setTimeout(() => onParagraphVisible(topIdx), 1200);
      },
      { threshold: 0.4 }
    );
    root.querySelectorAll('[data-p-idx]').forEach((el) => obs.observe(el));
    return () => {
      window.clearTimeout(debounce);
      obs.disconnect();
    };
  }, [html, doc.docId, restoreParagraph, onParagraphVisible, proseRef]);

  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // 1) 若用户正在拖选文字，不误触高亮点击弹窗
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) return;

    const el = e.target as HTMLElement;
    // 2) 链接与双链优先保留自己的点击行为
    if (el.closest('a')) return;
    const wikilink = el.closest('button.ed-wikilink-resolved') as HTMLElement | null;
    if (wikilink?.dataset.docId) {
      e.preventDefault();
      onClickWikilink(wikilink.dataset.docId);
      return;
    }
    if (el.closest('button.ed-wikilink-ambiguous')) return;

    // 3) 点击正文划线高亮 → 打开对应批注快捷卡
    const mark = el.closest('mark.ed-user-hl') as HTMLElement | null;
    if (mark && onClickHighlight) {
      const ids = (mark.dataset.annIds || mark.dataset.annId || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        e.preventDefault();
        onClickHighlight(ids);
      }
    }
  };

  return (
    <div ref={containerRef} className={`col-${doc.column}`}>
      <header className="dp-article-header">
        <div className="dp-article-kicker">
          <span>{COLUMN_LABELS[doc.column] ?? doc.column}</span>
          <span>·</span>
          <span>{SOURCE_LABELS[doc.source] ?? doc.source}</span>
          {doc.issueDate && (
            <>
              <span>·</span>
              <span>{doc.issueDate}</span>
            </>
          )}
        </div>
        <h1 className="dp-article-title">{doc.title}</h1>
        {doc.tags.length > 0 && (
          <div className="dp-article-tags">
            {doc.tags.slice(0, 8).map((t) => (
              <span key={t} className="dp-tag">{t}</span>
            ))}
          </div>
        )}
      </header>

      {doc.bannerUrl && !bannerFailed && (
        <div className="dp-banner-box" style={{ marginBottom: 22 }}>
          <img
            src={doc.bannerUrl}
            alt={doc.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBannerFailed(true)}
          />
        </div>
      )}

      <div
        ref={proseRef}
        className="dp-prose"
        onClick={handleProseClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
};

export const ReaderView: React.FC<ReaderViewProps> = ({
  docId,
  initialSideDocId,
  readState,
  annotations,
  onBack,
  onNavigateDoc,
  onToggleRead,
  onToggleBookmark,
  onUpdatePosition,
  onUpsertAnnotation,
  onDeleteAnnotation,
  onResolveConflict,
  onRefreshSync,
}) => {
  const [doc, setDoc] = useState<DocumentDetail | null>(null);
  const [sideDoc, setSideDoc] = useState<DocumentDetail | null>(null);
  const [sideHistory, setSideHistory] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [splitPreset, setSplitPreset] = useState<SplitPreset>(() =>
    window.innerWidth >= 1024 && initialSideDocId ? '62' : 'single'
  );
  const [mobileDrawerDoc, setMobileDrawerDoc] = useState<DocumentDetail | null>(null);
  const [mobileDrawerStack, setMobileDrawerStack] = useState<string[]>([]);

  // 选区快照与批注编撰器状态
  const mainArticleRef = useRef<HTMLDivElement | null>(null);
  const mainProseRef = useRef<HTMLDivElement | null>(null);
  const notesSectionRef = useRef<HTMLElement | null>(null);
  const topbarRef = useRef<HTMLDivElement | null>(null);
  const ttsBarRef = useRef<HTMLDivElement | null>(null);
  const topbarHighlightBtnRef = useRef<HTMLButtonElement | null>(null);
  const selectionBarRef = useRef<HTMLDivElement | null>(null);
  const barTouchLockUntilRef = useRef<number>(0);
  const clearSelectionTimerRef = useRef<number | null>(null);
  const [selectionSnap, setSelectionSnap] = useState<SelectionSnapshot | null>(null);
  const [selectionBarTop, setSelectionBarTop] = useState<number>(60);
  const [anchoredIds, setAnchoredIds] = useState<Set<string>>(() => new Set());
  const [inspectHighlightIds, setInspectHighlightIds] = useState<string[]>([]);

  const [composerOpen, setComposerOpen] = useState(false);
  const [editingAnn, setEditingAnn] = useState<AnnotationRecord | null>(null);
  const [composerKind, setComposerKind] = useState<'highlight' | 'doc_note'>('doc_note');
  const [composerQuote, setComposerQuote] = useState<string>('');
  const [composerAnchor, setComposerAnchor] = useState<TextQuoteAnchor | null>(null);
  const [composerAnchorError, setComposerAnchorError] = useState<string | null>(null);
  const [composerText, setComposerText] = useState<string>('');
  const [composerSubmitError, setComposerSubmitError] = useState<string | null>(null);
  const [savingNote, setSavingNote] = useState(false);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [refreshingSync, setRefreshingSync] = useState(false);

  // 内置段落朗读器状态（Gate R2）
  const ttsPlayerRef = useRef<EditorialTtsPlayer | null>(null);
  const [ttsOpen, setTtsOpen] = useState(false);
  const [ttsScrubRatio, setTtsScrubRatio] = useState<number | null>(null);
  const [ttsState, setTtsState] = useState<TtsStateSnapshot>(() => ({
    supported: isTtsSupported(),
    status: 'idle',
    currentIndex: 0,
    total: 0,
    rate: 1.15,
    voiceName: '',
    currentText: '',
    lang: 'zh-CN',
    progress: 0,
    elapsedSec: 0,
    totalSec: 0,
    error: null,
  }));

  useEffect(() => {
    const player = new EditorialTtsPlayer();
    ttsPlayerRef.current = player;
    const unsub = player.subscribe(setTtsState);
    return () => {
      unsub();
      player.stop();
      ttsPlayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    ttsPlayerRef.current?.stop();
    setTtsOpen(false);
  }, [docId]);

  const handleToggleTts = useCallback(() => {
    const player = ttsPlayerRef.current;
    if (!player) return;
    if (!ttsOpen) {
      const proseEl = mainProseRef.current;
      if (!proseEl) {
        setActionFeedback('正文尚未就绪，请稍候再试。');
        return;
      }
      const docHint = doc?.repoPath.includes('/日语/') ? 'ja-JP' : 'zh-CN';
      const count = player.loadFromProse(proseEl, docHint);
      if (count === 0) {
        setActionFeedback('本篇未检测到可朗读正文段落。');
        return;
      }
      setTtsOpen(true);
      player.play(0);
    } else {
      player.togglePlayPause();
    }
  }, [ttsOpen, doc?.repoPath]);

  const handleCloseTts = useCallback(() => {
    ttsPlayerRef.current?.stop();
    setTtsOpen(false);
  }, []);

  const handleCycleTtsRate = useCallback(() => {
    const player = ttsPlayerRef.current;
    if (!player) return;
    const idx = TTS_RATES.findIndex((r) => Math.abs(r - ttsState.rate) < 0.06);
    const nextRate = TTS_RATES[(idx + 1) % TTS_RATES.length] ?? 1.15;
    player.setRate(nextRate);
  }, [ttsState.rate]);

  const loadDocCached = useCallback(async (id: string): Promise<DocumentDetail> => {
    const previous = localStore.session();
    try {
      const fresh = await api.docDetail(id);
      if (!localStore.isSessionCurrent(previous)) throw new Error('阅读会话已结束');
      await localStore.cacheDoc(fresh, previous);
      return fresh;
    } catch (err) {
      if (!localStore.isSessionCurrent(previous) || (err instanceof ApiClientError && err.status < 500)) throw err;
      const cached = await localStore.getCachedDoc(id);
      if (cached) return cached;
      throw err;
    }
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setSelectionSnap(null);
    setInspectHighlightIds([]);
    setConfirmDeleteId(null);
    setActionFeedback(null);
    loadDocCached(docId)
      .then((d) => {
        if (!active) return;
        setDoc(d);
        setLoading(false);
        const autoPair = initialSideDocId ?? d.pairedDeepReadings[0]?.docId ?? d.pairedSourceDoc?.docId ?? null;
        if (autoPair && window.innerWidth >= 1024 && splitPreset !== 'single') {
          loadDocCached(autoPair).then((sd) => active && setSideDoc(sd)).catch(() => undefined);
        } else if (!autoPair) {
          setSideDoc(null);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '加载文章失败');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [docId, initialSideDocId, loadDocCached, splitPreset]);

  // 监听正文选区并实时保存含前后文的快照（桌面鼠标 / Android 触屏与 S-Pen / 键盘统一防失焦）
  useEffect(() => {
    if (!doc) return;
    const cancelClearTimer = () => {
      if (clearSelectionTimerRef.current !== null) {
        window.clearTimeout(clearSelectionTimerRef.current);
        clearSelectionTimerRef.current = null;
      }
    };
    const capture = (ev?: Event) => {
      if (composerOpen) return;
      if (Date.now() < barTouchLockUntilRef.current) return;
      const target = ev?.target;
      if (
        target instanceof Node &&
        (selectionBarRef.current?.contains(target) || topbarHighlightBtnRef.current?.contains(target))
      ) {
        return;
      }

      const proseEl = mainProseRef.current;
      if (!proseEl) return;
      const snap = captureSelectionSnapshot(proseEl, doc.docId, doc.contentRev);
      if (snap) {
        cancelClearTimer();
        const barBottom = Math.max(
          topbarRef.current?.getBoundingClientRect().bottom ?? 0,
          ttsBarRef.current?.getBoundingClientRect().bottom ?? 0
        );
        if (barBottom > 0) {
          setSelectionBarTop(Math.round(barBottom + 8));
        }
        setSelectionSnap(snap);
        return;
      }
      // 触屏点击底部操作条时，Android 常在 touchstart/click 之前先触发 selectionchange 收起选区；
      // 给 240ms 宽限窗口并在碰触操作条时加锁，避免按钮在 click 触发前卸载。
      cancelClearTimer();
      clearSelectionTimerRef.current = window.setTimeout(() => {
        clearSelectionTimerRef.current = null;
        if (Date.now() < barTouchLockUntilRef.current) return;
        const freshEl = mainProseRef.current;
        const stillHas = freshEl ? captureSelectionSnapshot(freshEl, doc.docId, doc.contentRev) : null;
        setSelectionSnap(stillHas);
      }, 240);
    };
    document.addEventListener('selectionchange', capture);
    document.addEventListener('mouseup', capture);
    document.addEventListener('keyup', capture);
    document.addEventListener('touchend', capture);
    return () => {
      cancelClearTimer();
      document.removeEventListener('selectionchange', capture);
      document.removeEventListener('mouseup', capture);
      document.removeEventListener('keyup', capture);
      document.removeEventListener('touchend', capture);
    };
  }, [doc, composerOpen]);

  const openLinkedDoc = useCallback(
    async (targetDocId: string) => {
      try {
        const linked = await loadDocCached(targetDocId);
        if (window.innerWidth >= 1024) {
          if (sideDoc) setSideHistory((prev) => [...prev.slice(-8), sideDoc.docId]);
          setSideDoc(linked);
          if (splitPreset === 'single') setSplitPreset('62');
        } else {
          if (mobileDrawerDoc) setMobileDrawerStack((prev) => [...prev.slice(-8), mobileDrawerDoc.docId]);
          setMobileDrawerDoc(linked);
        }
      } catch {
        onNavigateDoc(targetDocId);
      }
    },
    [loadDocCached, sideDoc, splitPreset, mobileDrawerDoc, onNavigateDoc]
  );

  const pairedTarget = useMemo(() => {
    if (!doc) return null;
    return doc.pairedDeepReadings[0] ?? doc.pairedSourceDoc ?? null;
  }, [doc]);

  const docAnnotations = useMemo(
    () =>
      annotations
        .filter((a) => a.docId === docId && !a.deletedAt)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [annotations, docId]
  );

  const deletedPendingDocAnns = useMemo(
    () =>
      annotations
        .filter((a) => a.docId === docId && needsDeleteAttention(a))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [annotations, docId]
  );

  const inspectedAnnotations = useMemo(() => {
    if (inspectHighlightIds.length === 0) return [];
    const byId = new Map(annotations.filter((a) => !a.deletedAt).map((a) => [a.id, a]));
    return inspectHighlightIds.map((id) => byId.get(id)).filter((a): a is AnnotationRecord => Boolean(a));
  }, [inspectHighlightIds, annotations]);

  // 若批注被删除或同步刷新，自动同步正在编辑的记录版本或关闭已删的预览弹卡
  useEffect(() => {
    if (inspectHighlightIds.length > 0 && inspectedAnnotations.length === 0) {
      setInspectHighlightIds([]);
    }
  }, [inspectHighlightIds.length, inspectedAnnotations.length]);

  useEffect(() => {
    if (!editingAnn) return;
    const latest = annotations.find((a) => a.id === editingAnn.id);
    if (latest && latest.rev !== editingAnn.rev) {
      setEditingAnn(latest);
    }
  }, [annotations, editingAnn]);

  const handleParagraphVisible = useCallback(
    (pIdx: number) => {
      if (!doc || pIdx <= 0) return;
      if (readState?.paragraphIndex === pIdx && readState.positionContentRev === doc.contentRev) return;
      onUpdatePosition(doc.docId, pIdx, doc.contentRev);
    },
    [doc, readState, onUpdatePosition]
  );

  const handleAnchoredChange = useCallback((ids: Set<string>) => {
    setAnchoredIds(ids);
  }, []);

  function openNewDocNoteComposer() {
    setEditingAnn(null);
    setComposerKind('doc_note');
    setComposerQuote('');
    setComposerAnchor(null);
    setComposerAnchorError(null);
    setComposerText('');
    setComposerSubmitError(null);
    setConfirmDeleteId(null);
    setComposerOpen(true);
  }

  function openHighlightComposerFromSnapshot(snap: SelectionSnapshot) {
    if (!doc || snap.docId !== doc.docId || snap.contentRev !== doc.contentRev) return;
    const match = buildAnchorFromSelection(
      doc.canonicalText,
      doc.contentRev,
      snap.selectedText,
      snap.contextBefore,
      snap.contextAfter,
      snap.relativeRatio
    );
    setEditingAnn(null);
    setComposerKind('highlight');
    setComposerQuote(snap.selectedText);
    setComposerText('');
    setComposerSubmitError(null);
    setConfirmDeleteId(null);

    if (match.ok) {
      setComposerAnchor(match.anchor);
      setComposerAnchorError(null);
    } else {
      setComposerAnchor(null);
      if (match.reason === 'ambiguous') {
        setComposerAnchorError(
          `所选文字在文中出现 ${match.matchCount ?? 2} 次且上下文相同，无法唯一定位划线。请多划前后几个字重试，或手动改存为整篇批注。`
        );
      } else if (match.reason === 'too_long') {
        setComposerAnchorError('单条划线批注最长支持 1000 字符，请缩短选区范围，或改存为整篇批注。');
      } else {
        setComposerAnchorError('所选范围跨特殊格式/公式未能精确匹配正文原文，请微调选区重试，或改存为整篇批注。');
      }
    }
    setComposerOpen(true);
  }

  function openEditComposer(ann: AnnotationRecord) {
    setInspectHighlightIds([]);
    setEditingAnn(ann);
    setComposerKind(ann.kind);
    setComposerQuote(ann.kind === 'highlight' ? ann.anchor.exact : '');
    setComposerAnchor(ann.kind === 'highlight' ? ann.anchor : null);
    setComposerAnchorError(null);
    setComposerText(ann.noteText);
    setComposerSubmitError(null);
    setConfirmDeleteId(null);
    setComposerOpen(true);
  }

  function scrollToNotesSection() {
    setInspectHighlightIds([]);
    notesSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function scrollToHighlightMark(annId: string) {
    const proseEl = mainProseRef.current;
    if (!proseEl) return;
    const marks = [...proseEl.querySelectorAll('mark.ed-user-hl')].filter((el) => {
      const ids = ((el as HTMLElement).dataset.annIds || (el as HTMLElement).dataset.annId || '').split(',');
      return ids.includes(annId);
    }) as HTMLElement[];
    if (marks.length === 0) return;
    marks[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
    for (const m of marks) {
      m.classList.remove('ed-user-hl-flash');
      void m.offsetWidth;
      m.classList.add('ed-user-hl-flash');
    }
  }

  async function handleSaveNote(e: React.FormEvent) {
    e.preventDefault();
    if (!doc || !composerText.trim()) return;
    if (composerKind === 'highlight' && !editingAnn && !composerAnchor) {
      setComposerSubmitError('当前选区未能锚定正文，无法直接保存为划线批注。请重新划选或点击「改存为整篇批注」。');
      return;
    }

    setSavingNote(true);
    setComposerSubmitError(null);
    try {
      const latestAnn = editingAnn ? annotations.find((a) => a.id === editingAnn.id) ?? editingAnn : null;
      const finalKind = latestAnn ? latestAnn.kind : composerKind;
      const finalAnchor = latestAnn
        ? latestAnn.kind === 'highlight'
          ? latestAnn.anchor
          : null
        : composerKind === 'highlight'
          ? composerAnchor
          : null;

      const res = await onUpsertAnnotation({
        id: latestAnn?.id,
        docId: latestAnn ? latestAnn.docId : doc.docId,
        kind: finalKind,
        anchor: finalAnchor,
        noteText: composerText.trim(),
        baseRev: latestAnn ? latestAnn.rev : 0,
      });

      if (!res.ok) {
        setComposerSubmitError(res.message || '保存失败，请重试。');
        return;
      }

      setComposerOpen(false);
      setSelectionSnap(null);
      window.getSelection()?.removeAllRanges();
      if (res.offline) {
        setActionFeedback('已暂存本机，联网后将自动同步并写回原笔记。');
      } else {
        setActionFeedback(finalKind === 'highlight' ? '划线批注已保存，正文已同步高亮。' : '整篇批注已保存。');
      }
    } finally {
      setSavingNote(false);
    }
  }

  async function handleConfirmDelete(ann: AnnotationRecord) {
    setDeletingId(ann.id);
    setActionFeedback(null);
    try {
      const latest = annotations.find((a) => a.id === ann.id) ?? ann;
      const res = await onDeleteAnnotation(latest);
      if (!res.ok) {
        setActionFeedback(res.message || '删除失败，请重试。');
        return;
      }
      setConfirmDeleteId(null);
      setInspectHighlightIds((prev) => prev.filter((id) => id !== ann.id));
      if (editingAnn?.id === ann.id) setComposerOpen(false);
      setActionFeedback('已删除批注；打开 Obsidian 后 W1 插件将自动从原笔记无损移除。');
    } finally {
      setDeletingId(null);
    }
  }

  async function handleConflictAction(
    ann: AnnotationRecord,
    resolution: 'keep_app' | 'keep_local_as_manual' | 'abort_writeback'
  ) {
    setActionFeedback(null);
    const res = await onResolveConflict(ann, resolution);
    if (!res.ok) {
      setActionFeedback(res.message || '冲突处理失败，请刷新后重试。');
    } else {
      setActionFeedback('已提交冲突处理指令，等待下轮同步更新状态。');
    }
  }

  async function handleManualRefresh() {
    setRefreshingSync(true);
    try {
      await onRefreshSync();
    } finally {
      setRefreshingSync(false);
    }
  }

  if (loading) {
    return <div className="dp-empty">正在调阅排印稿件…</div>;
  }
  if (error || !doc) {
    return (
      <div className="dp-empty">
        <p>{error || '未找到该篇文档'}</p>
        <button type="button" className="dp-btn" onClick={onBack}>返回头版</button>
      </div>
    );
  }

  const workspaceClass =
    splitPreset === '50' && sideDoc
      ? 'dp-reader-workspace split-50'
      : splitPreset === '62' && sideDoc
        ? 'dp-reader-workspace split-62'
        : 'dp-reader-workspace';

  const hasConflictOrPendingDelete =
    docAnnotations.some((a) => a.writeback.status === 'conflict' || a.writeback.status === 'blocked') ||
    deletedPendingDocAnns.length > 0;

  return (
    <div className={`col-${doc.column}`} style={{ display: 'flex', flexDirection: 'column', flex: 1 }}>
      <div ref={topbarRef} className="dp-reader-topbar">
        <div className="dp-reader-ribbon-left">
          <button type="button" className="dp-btn" onClick={onBack}>← 头版</button>

          {pairedTarget && (
            <div className="dp-binary-switch" aria-label="本刊与研读切换">
              <button type="button" className="active">
                {doc.pairOfDocId ? '深研' : '本刊'}
              </button>
              <button
                type="button"
                onClick={() => onNavigateDoc(pairedTarget.docId, doc.docId)}
                title={pairedTarget.title}
              >
                ⇄ 切至{doc.pairOfDocId ? '原刊' : '研读'}
              </button>
            </div>
          )}

          <div className="dp-split-presets" aria-label="大屏双栏预设">
            <button
              type="button"
              className={splitPreset === 'single' ? 'active' : ''}
              onClick={() => setSplitPreset('single')}
            >
              单栏
            </button>
            <button
              type="button"
              className={splitPreset === '62' ? 'active' : ''}
              onClick={() => {
                setSplitPreset('62');
                if (!sideDoc && pairedTarget) openLinkedDoc(pairedTarget.docId);
              }}
            >
              62:38
            </button>
            <button
              type="button"
              className={splitPreset === '50' ? 'active' : ''}
              onClick={() => {
                setSplitPreset('50');
                if (!sideDoc && pairedTarget) openLinkedDoc(pairedTarget.docId);
              }}
            >
              50:50
            </button>
          </div>
        </div>

        <div className="dp-reader-ribbon-right">
          {ttsState.supported && (
            <button
              type="button"
              className={`dp-btn ${ttsState.status === 'playing' ? 'dp-btn-active' : ''}`}
              onClick={handleToggleTts}
              title="内置段落朗读（高亮跟随、日语自动发音）"
            >
              {ttsState.status === 'playing' ? '❚❚ 朗读中' : ttsOpen ? '▶ 继续听' : '🔊 朗读'}
            </button>
          )}
          <button
            type="button"
            className={`dp-btn ${readState?.isRead ? 'dp-btn-active' : ''}`}
            onClick={() => onToggleRead(doc.docId, !readState?.isRead)}
          >
            {readState?.isRead ? '✓ 已读' : '标为已读'}
          </button>
          <button
            type="button"
            className={`dp-btn ${readState?.bookmarked ? 'dp-btn-active' : ''}`}
            onClick={() => onToggleBookmark(doc.docId, !readState?.bookmarked)}
          >
            {readState?.bookmarked ? '★ 已藏' : '☆ 收藏'}
          </button>
          <button
            type="button"
            className={`dp-btn ${docAnnotations.length > 0 || hasConflictOrPendingDelete ? 'dp-btn-active' : ''}`}
            onClick={scrollToNotesSection}
            title="跳转到本篇批注管理区（查看、编辑、删除）"
          >
            本篇批注 ({docAnnotations.length})
            {hasConflictOrPendingDelete && <span className="dp-attention-dot" aria-label="有同步中或待处理项" />}
          </button>
          {selectionSnap && !composerOpen ? (
            <button
              ref={topbarHighlightBtnRef}
              type="button"
              className="dp-btn dp-btn-highlight-cta"
              onPointerDown={() => {
                barTouchLockUntilRef.current = Date.now() + 1000;
                if (clearSelectionTimerRef.current !== null) {
                  window.clearTimeout(clearSelectionTimerRef.current);
                  clearSelectionTimerRef.current = null;
                }
              }}
              onTouchStart={() => {
                barTouchLockUntilRef.current = Date.now() + 1000;
                if (clearSelectionTimerRef.current !== null) {
                  window.clearTimeout(clearSelectionTimerRef.current);
                  clearSelectionTimerRef.current = null;
                }
              }}
              onMouseDown={(e) => {
                barTouchLockUntilRef.current = Date.now() + 800;
                e.preventDefault();
              }}
              onClick={() => openHighlightComposerFromSnapshot(selectionSnap)}
            >
              ✎ 划线批注
            </button>
          ) : (
            <button
              type="button"
              className="dp-btn dp-btn-primary"
              onClick={openNewDocNoteComposer}
            >
              ✎ 写批注
            </button>
          )}
        </div>
      </div>

      {ttsOpen && (() => {
        const displayRatio = ttsScrubRatio ?? ttsState.progress;
        const sliderVal = Math.round(displayRatio * 1000);
        const displaySec = ttsScrubRatio !== null ? ttsScrubRatio * ttsState.totalSec : ttsState.elapsedSec;
        const previewIdx =
          ttsScrubRatio !== null
            ? (ttsPlayerRef.current?.previewIndexForRatio(ttsScrubRatio) ?? ttsState.currentIndex)
            : ttsState.currentIndex;
        const pct = Math.round(displayRatio * 100);
        return (
          <div ref={ttsBarRef} className="dp-tts-bar" role="region" aria-label="文章段落朗读控制条">
            <div className="dp-tts-top-row">
              <div className="dp-tts-controls">
                <button type="button" className="dp-btn" onClick={() => ttsPlayerRef.current?.prev()} disabled={ttsState.currentIndex <= 0} title="上一段">
                  ⏮
                </button>
                <button type="button" className="dp-btn dp-btn-primary" onClick={() => ttsPlayerRef.current?.togglePlayPause()}>
                  {ttsState.status === 'playing' ? '❚❚ 暂停' : '▶ 播放'}
                </button>
                <button type="button" className="dp-btn" onClick={() => ttsPlayerRef.current?.next()} disabled={ttsState.currentIndex + 1 >= ttsState.total} title="下一段">
                  ⏭
                </button>
                <button type="button" className="dp-btn" onClick={handleCycleTtsRate} title="切换朗读倍速">
                  {ttsState.rate.toFixed(2).replace(/0$/, '')}x
                </button>
                <span className="dp-tts-meta">
                  {ttsState.total > 0 ? `第 ${previewIdx + 1} / ${ttsState.total} 段` : '准备中'}
                  {' · '}
                  {ttsState.lang === 'ja-JP' ? '日语' : ttsState.lang === 'en-US' ? '英文' : '中文'}
                </span>
              </div>
              <div className="dp-tts-right">
                <span className="dp-tts-tip" title="手机息屏长听推荐使用 Edge「大声朗读」或 Google「阅读模式」">
                  {ttsState.error ? ttsState.error : '息屏长听推荐 Edge 大声朗读 / Google 阅读模式'}
                </span>
                <button type="button" className="dp-btn dp-btn-ghost" onClick={handleCloseTts} aria-label="关闭朗读">
                  ✕
                </button>
              </div>
            </div>

            <div className="dp-tts-progress-row">
              <span className="dp-tts-time">{formatTtsDuration(displaySec)}</span>
              <input
                type="range"
                className="dp-tts-slider"
                aria-label="朗读进度条（拖动或点击跳转段落）"
                min={0}
                max={1000}
                step={1}
                value={sliderVal}
                style={{ '--tts-pct': `${pct}%` } as React.CSSProperties}
                onPointerDown={() => setTtsScrubRatio(ttsState.progress)}
                onTouchStart={() => setTtsScrubRatio(ttsState.progress)}
                onChange={(e) => {
                  const r = Number(e.target.value) / 1000;
                  if (ttsScrubRatio !== null) {
                    setTtsScrubRatio(r);
                  } else {
                    ttsPlayerRef.current?.seekToRatio(r);
                  }
                }}
                onPointerUp={(e) => {
                  const r = Number((e.target as HTMLInputElement).value) / 1000;
                  setTtsScrubRatio(null);
                  ttsPlayerRef.current?.seekToRatio(r);
                }}
                onTouchEnd={(e) => {
                  const r = Number((e.target as HTMLInputElement).value) / 1000;
                  setTtsScrubRatio(null);
                  ttsPlayerRef.current?.seekToRatio(r);
                }}
                onBlur={() => {
                  if (ttsScrubRatio !== null) {
                    const r = ttsScrubRatio;
                    setTtsScrubRatio(null);
                    ttsPlayerRef.current?.seekToRatio(r);
                  }
                }}
              />
              <span className="dp-tts-time">
                {formatTtsDuration(ttsState.totalSec)} · {pct}%
              </span>
            </div>
          </div>
        );
      })()}

      {actionFeedback && (
        <div className="dp-toast-bar">
          <span>{actionFeedback}</span>
          <button type="button" className="dp-btn dp-btn-ghost" onClick={() => setActionFeedback(null)}>关闭</button>
        </div>
      )}

      <div className={workspaceClass}>
        <article className="dp-article-pane">
          <div className="dp-article-measure">
            <ArticleContent
              doc={doc}
              annotations={docAnnotations}
              onClickWikilink={openLinkedDoc}
              onClickHighlight={(ids) => setInspectHighlightIds(ids)}
              onAnchoredChange={handleAnchoredChange}
              onParagraphVisible={handleParagraphVisible}
              restoreParagraph={readState?.positionContentRev === doc.contentRev ? readState.paragraphIndex : null}
              containerRef={mainArticleRef}
              proseRefExternal={mainProseRef}
            />

            {/* 反向链接 */}
            {doc.backlinks.length > 0 && (
              <section style={{ marginTop: 28, paddingTop: 14, borderTop: '1px solid var(--rule-hairline)' }}>
                <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ink-muted)', marginBottom: 8 }}>
                  BACKLINKS · 被以下 {doc.backlinks.length} 篇提及
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {doc.backlinks.map((bl) => (
                    <button key={bl.docId} type="button" className="dp-btn" onClick={() => openLinkedDoc(bl.docId)}>
                      {bl.title}
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* 批注与写回状态区 */}
            <section id="dp-notes-section" ref={notesSectionRef} className="dp-notes-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                <h2 style={{ fontFamily: 'var(--font-serif)', fontSize: 18, margin: 0 }}>
                  本篇批注（{docAnnotations.length}）
                </h2>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="dp-btn" onClick={handleManualRefresh} disabled={refreshingSync}>
                    {refreshingSync ? '同步中…' : '↻ 刷新状态'}
                  </button>
                  <button type="button" className="dp-btn" onClick={openNewDocNoteComposer}>
                    + 添加整篇批注
                  </button>
                </div>
              </div>

              {docAnnotations.length === 0 ? (
                <p style={{ fontSize: 13, color: 'var(--ink-muted)' }}>
                  划选正文任意文段即可在底部唤起「✎ 划线批注」，或在顶部点击「✎ 写批注」添加整篇批注。点击正文中的黄色划线可随时预览、编辑或删除。
                </p>
              ) : (
                docAnnotations.map((ann) => {
                  const isHighlight = ann.kind === 'highlight';
                  const isAnchoredInDom = isHighlight && anchoredIds.has(ann.id);
                  const unanchored = isHighlight && !isAnchoredInDom;
                  const reasonText = formatBlockedReason(ann.writeback.blockedReason);
                  const confirming = confirmDeleteId === ann.id;
                  const deleting = deletingId === ann.id;

                  return (
                    <div key={ann.id} className={`dp-note-card ${isHighlight ? 'dp-note-card-hl' : 'dp-note-card-doc'}`}>
                      <div className="dp-note-kind-row">
                        <span className={`dp-kind-badge ${isHighlight ? 'hl' : 'doc'}`}>
                          {isHighlight ? '正文划线' : '整篇批注'}
                        </span>
                        {isHighlight && isAnchoredInDom && (
                          <button
                            type="button"
                            className="dp-link-inline"
                            onClick={() => scrollToHighlightMark(ann.id)}
                          >
                            定位到文中划线 ↑
                          </button>
                        )}
                      </div>

                      {isHighlight && (
                        <button
                          type="button"
                          className="dp-note-quote dp-note-quote-btn"
                          onClick={() => isAnchoredInDom && scrollToHighlightMark(ann.id)}
                          title={isAnchoredInDom ? '点击跳回正文高亮处' : '原文可能已修订'}
                        >
                          「{ann.anchor.exact}」
                          {unanchored && (
                            <span style={{ marginLeft: 6, color: 'var(--accent-art)', fontSize: 11 }}>
                              [原文已修订 · 失锚保留]
                            </span>
                          )}
                        </button>
                      )}
                      <div className="dp-note-text">{ann.noteText}</div>

                      {ann.writeback.status === 'conflict' && (
                        <div className="dp-alert" style={{ marginTop: 8 }}>
                          <div>检测到 Obsidian 本地修改了该行：{ann.writeback.conflictLocalLine ?? '（本地行已移除）'}</div>
                          <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                            <button type="button" className="dp-btn dp-btn-primary" onClick={() => handleConflictAction(ann, 'keep_app')}>
                              以 App 版本覆盖写回
                            </button>
                            <button type="button" className="dp-btn" onClick={() => handleConflictAction(ann, 'keep_local_as_manual')}>
                              保留本地为手写行（需人工整理）
                            </button>
                            <button type="button" className="dp-btn" onClick={() => handleConflictAction(ann, 'abort_writeback')}>
                              仅留云端（放弃写回）
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="dp-note-footer">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span>{ann.updatedAt.slice(0, 16).replace('T', ' ')}</span>
                          <span className={`dp-wb-chip dp-wb-${ann.writeback.status}`}>
                            {formatWritebackStatus(ann)}
                            {reasonText ? `（${reasonText}）` : ''}
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <button type="button" className="dp-btn" onClick={() => openEditComposer(ann)}>
                            编辑
                          </button>
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="dp-btn dp-btn-danger-solid"
                                disabled={deleting}
                                onClick={() => handleConfirmDelete(ann)}
                              >
                                {deleting ? '删除中…' : '确认删除'}
                              </button>
                              <button type="button" className="dp-btn" onClick={() => setConfirmDeleteId(null)}>
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="dp-btn dp-btn-danger"
                              disabled={deleting}
                              onClick={() => setConfirmDeleteId(ann.id)}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}

              {/* 已删除批注的写回/冲突追踪（防止删后写回冲突从界面消失） */}
              {deletedPendingDocAnns.length > 0 && (
                <div className="dp-deleted-wb-box">
                  <div className="dp-deleted-wb-title">
                    已删除批注 · 原笔记移除同步中 / 冲突待处理（{deletedPendingDocAnns.length}）
                  </div>
                  {deletedPendingDocAnns.map((ann) => {
                    const reasonText = formatBlockedReason(ann.writeback.blockedReason);
                    return (
                      <div key={ann.id} className="dp-note-card dp-note-card-deleted">
                        <div className="dp-note-text" style={{ textDecoration: 'line-through', opacity: 0.78 }}>
                          {ann.noteText}
                        </div>
                        {ann.writeback.status === 'conflict' && (
                          <div className="dp-alert" style={{ marginTop: 8 }}>
                            <div>删除写回冲突 — 本地行现为：{ann.writeback.conflictLocalLine ?? '（本地行已不存在）'}</div>
                            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                              <button type="button" className="dp-btn dp-btn-primary" onClick={() => handleConflictAction(ann, 'keep_app')}>
                                强制按删除意图移除本地行
                              </button>
                              <button type="button" className="dp-btn" onClick={() => handleConflictAction(ann, 'keep_local_as_manual')}>
                                保留本地内容（人工处理）
                              </button>
                              <button type="button" className="dp-btn" onClick={() => handleConflictAction(ann, 'abort_writeback')}>
                                停止写回删除
                              </button>
                            </div>
                          </div>
                        )}
                        <div className="dp-note-footer">
                          <span>已删除于 {ann.deletedAt?.slice(0, 16).replace('T', ' ')}</span>
                          <span className={`dp-wb-chip dp-wb-${ann.writeback.status}`}>
                            {formatWritebackStatus(ann)}
                            {reasonText ? `（${reasonText}）` : ''}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </article>

        {/* Tab S9 Ultra / 桌面端右侧并排对照栏 */}
        {splitPreset !== 'single' && sideDoc && (
          <aside className="dp-side-pane">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, paddingBottom: 10, borderBottom: '1px solid var(--rule-hairline)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {sideHistory.length > 0 && (
                  <button
                    type="button"
                    className="dp-btn"
                    onClick={() => {
                      const prevId = sideHistory[sideHistory.length - 1];
                      setSideHistory((h) => h.slice(0, -1));
                      loadDocCached(prevId).then(setSideDoc).catch(() => undefined);
                    }}
                  >
                    ← 返回
                  </button>
                )}
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ink-muted)' }}>
                  对照阅读 · {SOURCE_LABELS[sideDoc.source]}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="dp-btn" onClick={() => onNavigateDoc(sideDoc.docId, doc.docId)}>
                  转为主栏
                </button>
                <button type="button" className="dp-btn" onClick={() => setSplitPreset('single')}>
                  收起
                </button>
              </div>
            </div>
            <ArticleContent
              doc={sideDoc}
              annotations={annotations.filter((a) => a.docId === sideDoc.docId && !a.deletedAt)}
              onClickWikilink={openLinkedDoc}
              onClickHighlight={(ids) => setInspectHighlightIds(ids)}
            />
          </aside>
        )}
      </div>

      {/* PC + Android 顶部悬浮选区操作条（贴紧顶栏下方，彻底避开 Chrome 底部 Google 点按搜索与手势导航栏） */}
      {selectionSnap && !composerOpen && (
        <div
          ref={selectionBarRef}
          className="dp-selection-bar"
          style={{ top: `${selectionBarTop}px` }}
          role="toolbar"
          aria-label="划选批注操作"
          onPointerDown={() => {
            barTouchLockUntilRef.current = Date.now() + 1000;
            if (clearSelectionTimerRef.current !== null) {
              window.clearTimeout(clearSelectionTimerRef.current);
              clearSelectionTimerRef.current = null;
            }
          }}
          onTouchStart={() => {
            barTouchLockUntilRef.current = Date.now() + 1000;
            if (clearSelectionTimerRef.current !== null) {
              window.clearTimeout(clearSelectionTimerRef.current);
              clearSelectionTimerRef.current = null;
            }
          }}
          onMouseDown={(e) => {
            barTouchLockUntilRef.current = Date.now() + 800;
            e.preventDefault();
          }}
        >
          <span className="dp-selection-quote">「{selectionSnap.selectedText}」</span>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              className="dp-btn"
              style={{ background: 'var(--bg-page)', color: 'var(--ink-primary)' }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openHighlightComposerFromSnapshot(selectionSnap)}
            >
              ✎ 划线批注
            </button>
            <button
              type="button"
              className="dp-btn dp-btn-ghost"
              style={{ color: 'var(--bg-page)' }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                barTouchLockUntilRef.current = 0;
                setSelectionSnap(null);
                window.getSelection()?.removeAllRanges();
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* 点击正文高亮后立即弹出的快捷批注卡（支持直接查看、编辑、删除） */}
      {inspectedAnnotations.length > 0 && (
        <div className="dp-backdrop" onClick={() => setInspectHighlightIds([])}>
          <div className="dp-modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <div className="dp-modal-header">
              <h2>正文划线批注（{inspectedAnnotations.length}）</h2>
              <button type="button" className="dp-btn" onClick={() => setInspectHighlightIds([])}>关闭</button>
            </div>
            <div className="dp-modal-body">
              {inspectedAnnotations.map((ann) => {
                const reasonText = formatBlockedReason(ann.writeback.blockedReason);
                const confirming = confirmDeleteId === ann.id;
                const deleting = deletingId === ann.id;
                return (
                  <div key={ann.id} className="dp-note-card dp-note-card-hl">
                    {ann.kind === 'highlight' && <div className="dp-note-quote">「{ann.anchor.exact}」</div>}
                    <div className="dp-note-text">{ann.noteText}</div>
                    <div className="dp-note-footer">
                      <span className={`dp-wb-chip dp-wb-${ann.writeback.status}`}>
                        {formatWritebackStatus(ann)}
                        {reasonText ? `（${reasonText}）` : ''}
                      </span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="dp-btn" onClick={() => openEditComposer(ann)}>
                          编辑
                        </button>
                        {confirming ? (
                          <>
                            <button
                              type="button"
                              className="dp-btn dp-btn-danger-solid"
                              disabled={deleting}
                              onClick={() => handleConfirmDelete(ann)}
                            >
                              {deleting ? '删除中…' : '确认删除'}
                            </button>
                            <button type="button" className="dp-btn" onClick={() => setConfirmDeleteId(null)}>
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="dp-btn dp-btn-danger"
                            disabled={deleting}
                            onClick={() => setConfirmDeleteId(ann.id)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
                <button type="button" className="dp-btn" onClick={scrollToNotesSection}>
                  前往文末全部批注 →
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* S26U 单层双链抽屉 */}
      {mobileDrawerDoc && (
        <div className="dp-backdrop" onClick={() => { setMobileDrawerDoc(null); setMobileDrawerStack([]); }}>
          <div className="dp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="dp-modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {mobileDrawerStack.length > 0 && (
                  <button
                    type="button"
                    className="dp-btn"
                    onClick={() => {
                      const prevId = mobileDrawerStack[mobileDrawerStack.length - 1];
                      setMobileDrawerStack((s) => s.slice(0, -1));
                      loadDocCached(prevId).then(setMobileDrawerDoc).catch(() => undefined);
                    }}
                  >
                    ←
                  </button>
                )}
                <h2 style={{ fontSize: 15 }}>关联笔记</h2>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="dp-btn"
                  onClick={() => {
                    const id = mobileDrawerDoc.docId;
                    setMobileDrawerDoc(null);
                    setMobileDrawerStack([]);
                    onNavigateDoc(id);
                  }}
                >
                  全屏打开
                </button>
                <button type="button" className="dp-btn" onClick={() => { setMobileDrawerDoc(null); setMobileDrawerStack([]); }}>
                  关闭
                </button>
              </div>
            </div>
            <div className="dp-modal-body">
              <ArticleContent
                doc={mobileDrawerDoc}
                annotations={annotations.filter((a) => a.docId === mobileDrawerDoc.docId && !a.deletedAt)}
                onClickWikilink={openLinkedDoc}
                onClickHighlight={(ids) => setInspectHighlightIds(ids)}
              />
            </div>
          </div>
        </div>
      )}

      {/* 批注编撰 / 编辑弹窗（含精确锚定反馈 + 直接删除入口） */}
      {composerOpen && (
        <div className="dp-backdrop" onClick={() => setComposerOpen(false)}>
          <div className="dp-modal" style={{ maxWidth: 540 }} onClick={(e) => e.stopPropagation()}>
            <div className="dp-modal-header">
              <h2>{editingAnn ? '编辑批注' : composerKind === 'highlight' ? '正文划线批注' : '写整篇批注'}</h2>
              <button type="button" className="dp-btn" onClick={() => setComposerOpen(false)}>关闭</button>
            </div>
            <form className="dp-modal-body" onSubmit={handleSaveNote}>
              {composerQuote && (
                <div className="dp-note-card dp-note-card-hl" style={{ marginBottom: 12 }}>
                  <div className="dp-note-quote" style={{ marginBottom: composerAnchorError ? 6 : 0 }}>
                    摘录：「{composerQuote}」
                  </div>
                  {!editingAnn && composerKind === 'highlight' && composerAnchor && (
                    <div style={{ fontSize: 12, color: 'var(--accent-study)', marginTop: 4 }}>
                      ✓ 已精确锚定正文，保存后将在文中显示明显高亮划线。
                    </div>
                  )}
                </div>
              )}

              {composerAnchorError && composerKind === 'highlight' && !editingAnn && (
                <div className="dp-alert" style={{ marginBottom: 12 }}>
                  <div>{composerAnchorError}</div>
                  <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="dp-btn" onClick={() => setComposerOpen(false)}>
                      返回重新划选
                    </button>
                    <button
                      type="button"
                      className="dp-btn"
                      onClick={() => {
                        setComposerKind('doc_note');
                        setComposerQuote('');
                        setComposerAnchor(null);
                        setComposerAnchorError(null);
                        setComposerSubmitError(null);
                      }}
                    >
                      改存为整篇批注
                    </button>
                  </div>
                </div>
              )}

              {composerSubmitError && <div className="dp-alert" style={{ marginBottom: 12 }}>{composerSubmitError}</div>}

              <textarea
                className="dp-textarea"
                placeholder="记下你的观察、作品集转译想法或反例批判…"
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                autoFocus
                required
                maxLength={4000}
              />

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
                <div>
                  {editingAnn && (
                    confirmDeleteId === editingAnn.id ? (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="dp-btn dp-btn-danger-solid"
                          disabled={deletingId === editingAnn.id}
                          onClick={() => handleConfirmDelete(editingAnn)}
                        >
                          {deletingId === editingAnn.id ? '删除中…' : '确认删除这条批注'}
                        </button>
                        <button type="button" className="dp-btn" onClick={() => setConfirmDeleteId(null)}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="dp-btn dp-btn-danger"
                        onClick={() => setConfirmDeleteId(editingAnn.id)}
                      >
                        删除这条批注
                      </button>
                    )
                  )}
                </div>

                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="dp-btn" onClick={() => setComposerOpen(false)}>取消</button>
                  <button
                    type="submit"
                    className="dp-btn dp-btn-primary"
                    disabled={savingNote || !composerText.trim() || (composerKind === 'highlight' && !editingAnn && !composerAnchor)}
                  >
                    {savingNote ? '正在保存…' : '保存批注'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
