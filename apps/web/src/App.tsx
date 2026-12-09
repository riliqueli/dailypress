import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnnotationRecord,
  ClientOpEnvelope,
  DocSummary,
  EditionDay,
  OpResultItem,
  ReadStateRecord,
  TextQuoteAnchor,
} from '@daily-reader/contract';
import { api, ApiClientError } from './lib/api.ts';
import { localStore, OFFLINE_SESSION_KEY } from './lib/localStore.ts';
import { createUlid } from './lib/ulid.ts';
import { hasActiveWriteback } from './lib/writebackLabels.ts';
import { AuthGate } from './components/AuthGate.tsx';
import { FrontpageView } from './components/FrontpageView.tsx';
import { ReaderView } from './components/ReaderView.tsx';
import { DigestView } from './components/DigestView.tsx';
import { SearchModal } from './components/SearchModal.tsx';
import { NotesView } from './components/NotesView.tsx';
import { ReviewView } from './components/ReviewView.tsx';
import { SettingsModal, type FontSizeMode, type ThemeMode } from './components/SettingsModal.tsx';

export interface MutationResult {
  ok: boolean;
  offline?: boolean;
  conflict?: boolean;
  message?: string;
}

type RouteState =
  | { view: 'frontpage' }
  | { view: 'reader'; docId: string; sideDocId?: string | null }
  | { view: 'digest'; digestId: string }
  | { view: 'notes' }
  | { view: 'review' };

function parseLocation(): RouteState {
  const path = window.location.pathname;
  const mDoc = path.match(/^\/doc\/([0-9A-HJKMNP-TV-Z]{26})$/);
  if (mDoc) return { view: 'reader', docId: mDoc[1] };
  const mDig = path.match(/^\/digest\/([0-9A-HJKMNP-TV-Z]{26})$/);
  if (mDig) return { view: 'digest', digestId: mDig[1] };
  if (path === '/notes') return { view: 'notes' };
  if (path === '/review') return { view: 'review' };
  return { view: 'frontpage' };
}

function getDateRangeLast90Days(): { from: string; to: string } {
  const now = new Date();
  const bjt = new Date(now.getTime() + 8 * 3600_000);
  const to = bjt.toISOString().slice(0, 10);
  const fromDate = new Date(bjt.getTime() - 90 * 86_400_000);
  const from = fromDate.toISOString().slice(0, 10);
  return { from, to };
}

export const App: React.FC = () => {
  const [authState, setAuthState] = useState<'checking' | 'unauthed' | 'authed'>('checking');
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);
  const [route, setRoute] = useState<RouteState>(parseLocation);
  const [editions, setEditions] = useState<EditionDay[]>([]);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [readMap, setReadMap] = useState<Map<string, ReadStateRecord>>(() => new Map());
  const [serverAnnotations, setServerAnnotations] = useState<AnnotationRecord[]>([]);
  const [pendingOps, setPendingOps] = useState<ClientOpEnvelope[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [offlineBanner, setOfflineBanner] = useState<string | null>(null);

  const [theme, setTheme] = useState<ThemeMode>(() => (localStorage.getItem('dp_theme') === 'ink' ? 'ink' : 'paper'));
  const [fontSize, setFontSize] = useState<FontSizeMode>(() => {
    const v = localStorage.getItem('dp_font_size');
    return v === 'compact' || v === 'large' ? v : 'standard';
  });

  const syncCursorRef = useRef<{ epoch: number; seq: number }>({ epoch: 1, seq: 0 });
  const flushPromiseRef = useRef<Promise<Map<string, OpResultItem>> | null>(null);
  const opResultsRef = useRef<Map<string, OpResultItem>>(new Map());
  const inFlightAnnOpsRef = useRef<Map<string, Promise<MutationResult>>>(new Map());
  const sessionRevision = useRef(0);

  const endSession = useCallback(async (preserveOutbox = false) => {
    sessionRevision.current++;
    localStore.lockSession();
    setAuthState('unauthed');
    setSettingsOpen(false);
    setSearchOpen(false);
    setEditions([]);
    setServerAnnotations([]);
    if (!preserveOutbox) setPendingOps([]);
    setReadMap(new Map());
    setSelectedDate(null);
    setOfflineBanner(preserveOutbox ? '登录已过期，未同步的本地改动已安全保留，重新登录后将自动恢复上传。' : null);
    opResultsRef.current.clear();
    inFlightAnnOpsRef.current.clear();
    syncCursorRef.current = { epoch: 1, seq: 0 };
    if (preserveOutbox) {
      await localStore.wipeSessionCacheKeepOutbox().catch(() => undefined);
    } else {
      // Explicit logout clears everything including local outbox.
      await localStore.wipeAllPrivateData().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    const onLogout = (event: StorageEvent) => {
      // Cross-tab lock preserves shared IndexedDB outbox; explicit logout tab already wiped all data itself.
      if (event.key === OFFLINE_SESSION_KEY && localStore.isLocked()) void endSession(true);
    };
    window.addEventListener('storage', onLogout);
    return () => window.removeEventListener('storage', onLogout);
  }, [endSession]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('dp_theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.fontSize = fontSize;
    localStorage.setItem('dp_font_size', fontSize);
  }, [fontSize]);

  useEffect(() => {
    const onPop = () => setRoute(parseLocation());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((next: RouteState) => {
    setRoute(next);
    const url =
      next.view === 'reader'
        ? `/doc/${next.docId}`
        : next.view === 'digest'
          ? `/digest/${next.digestId}`
          : next.view === 'notes'
            ? '/notes'
            : next.view === 'review'
              ? '/review'
              : '/';
    if (window.location.pathname !== url) {
      window.history.pushState(null, '', url);
    }
  }, []);

  const applyAccountSnapshot = useCallback((snap: { storageEpoch: number; headSeq: number; readState: ReadStateRecord[]; annotations: AnnotationRecord[] }) => {
    syncCursorRef.current = { epoch: snap.storageEpoch, seq: snap.headSeq };
    const rm = new Map<string, ReadStateRecord>();
    for (const r of snap.readState) rm.set(r.docId, r);
    setReadMap(rm);
    setServerAnnotations(snap.annotations);
    localStore.saveSnapshot(snap);
  }, []);

  const refreshPendingOps = useCallback(async () => {
    const queued = await localStore.listQueuedOps();
    setPendingOps(queued);
    return queued;
  }, []);

  const pullIncrementalSync = useCallback(async () => {
    const revision = sessionRevision.current;
    const previous = localStore.session();
    if (!localStore.isSessionCurrent(previous)) return;
    try {
      let hasMore = true;
      while (hasMore) {
        const cursor = syncCursorRef.current;
        const res = await api.sync(cursor.seq, cursor.epoch);
        if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous) || syncCursorRef.current !== cursor) return;
        syncCursorRef.current = { epoch: res.storageEpoch, seq: res.nextSeq };
        if (res.changes.length > 0) {
          setReadMap((prev) => {
            const next = new Map(prev);
            for (const ch of res.changes) {
              if (ch.entityType === 'read_state') {
                const r = ch.payload as ReadStateRecord;
                next.set(r.docId, r);
              }
            }
            return next;
          });
          setServerAnnotations((prev) => {
            const map = new Map(prev.map((a) => [a.id, a]));
            for (const ch of res.changes) {
              if (ch.entityType === 'annotation') {
                const a = ch.payload as AnnotationRecord;
                map.set(a.id, a);
              } else if (ch.entityType === 'writeback') {
                const existing = map.get(ch.entityId);
                if (existing) map.set(ch.entityId, { ...existing, writeback: ch.payload as AnnotationRecord['writeback'] });
              }
            }
            return [...map.values()];
          });
        }
        hasMore = res.hasMore;
      }
      setOfflineBanner((cur) => (cur && cur.includes('离线') ? null : cur));
    } catch (err) {
      if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) return;
      if (err instanceof ApiClientError && err.code === 'RESYNC_REQUIRED') {
        try {
          const snap = await api.exportSnapshot();
          if (revision === sessionRevision.current && localStore.isSessionCurrent(previous)) applyAccountSnapshot(snap);
        } catch (snapshotError) {
          if (revision === sessionRevision.current && snapshotError instanceof ApiClientError &&
              (snapshotError.status === 401 || snapshotError.code === 'DEVICE_REVOKED')) await endSession(true);
        }
      } else if (err instanceof ApiClientError && (err.status === 401 || err.code === 'DEVICE_REVOKED')) {
        await endSession(true);
      }
    }
  }, [applyAccountSnapshot, endSession]);

  const flushOutbox = useCallback(async (): Promise<Map<string, OpResultItem>> => {
    if (flushPromiseRef.current) return flushPromiseRef.current;
    const revision = sessionRevision.current;
    const previous = localStore.session();
    if (!localStore.isSessionCurrent(previous)) return new Map();

    const run = (async () => {
      const resultsMap = new Map<string, OpResultItem>();
      let currentBatch: ClientOpEnvelope[] = [];
      try {
        const attempted = new Set<string>();
        let hasUnresolved = false;
        const textEncoder = new TextEncoder();
        const MAX_BATCH_BYTES = 300_000;
        const pickByteBoundedBatch = (candidates: ClientOpEnvelope[]): ClientOpEnvelope[] => {
          const out: ClientOpEnvelope[] = [];
          let usedBytes = 16; // {"ops":[]}
          for (const op of candidates) {
            const opBytes = textEncoder.encode(JSON.stringify(op)).byteLength + 1;
            if (out.length > 0 && (out.length >= 50 || usedBytes + opBytes > MAX_BATCH_BYTES)) break;
            out.push(op);
            usedBytes += opBytes;
          }
          return out;
        };
        while (revision === sessionRevision.current && localStore.isSessionCurrent(previous)) {
          const queued = await localStore.listQueuedOps();
          const batch = pickByteBoundedBatch(queued.filter(op => !attempted.has(op.opId)));
          currentBatch = batch;
          if (batch.length === 0 || revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) break;
          let res;
          try {
            res = await api.submitOps(batch);
          } catch (batchErr) {
            if (batchErr instanceof ApiClientError && (batchErr.status === 400 || batchErr.status === 413)) {
              if (batch.length === 1) {
                const bad = batch[0];
                const rejectedItem: OpResultItem = {
                  opId: bad.opId,
                  status: 'rejected',
                  code: batchErr.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST',
                  message: batchErr.message || (batchErr.status === 413 ? '单条改动超出服务端体积限制，已保留在本地队列' : '请求格式无效'),
                };
                resultsMap.set(bad.opId, rejectedItem);
                opResultsRef.current.set(bad.opId, rejectedItem);
                attempted.add(bad.opId);
                hasUnresolved = true;
                if (batchErr.status === 400) {
                  if (localStore.saveRejectedOp(bad, rejectedItem.message || 'HTTP 400')) {
                    await localStore.removeQueuedOps([bad.opId]);
                    await refreshPendingOps();
                  }
                }
                continue;
              }
              // 批量 400 / 413 时拆成单条逐个提交，隔离坏记录或大记录避免丢稿
              for (const single of batch) {
                if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) return resultsMap;
                attempted.add(single.opId);
                try {
                  const singleRes = await api.submitOps([single]);
                  let canRemove = true;
                  for (const item of singleRes.results) {
                    resultsMap.set(item.opId, item);
                    opResultsRef.current.set(item.opId, item);
                    if (item.status === 'conflict' || item.status === 'rejected') {
                      hasUnresolved = true;
                      if (!localStore.saveRejectedOp(single, item.status === 'rejected' ? item.message : item.code)) {
                        canRemove = false;
                      }
                    }
                  }
                  if (canRemove) await localStore.removeQueuedOps([single.opId]);
                } catch (singleErr) {
                  if (singleErr instanceof ApiClientError && (singleErr.status === 400 || singleErr.status === 413)) {
                    const rejectedItem: OpResultItem = {
                      opId: single.opId,
                      status: 'rejected',
                      code: singleErr.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST',
                      message: singleErr.message || '请求格式无效',
                    };
                    resultsMap.set(single.opId, rejectedItem);
                    opResultsRef.current.set(single.opId, rejectedItem);
                    hasUnresolved = true;
                    if (singleErr.status === 400) {
                      if (localStore.saveRejectedOp(single, rejectedItem.message || 'HTTP 400')) {
                        await localStore.removeQueuedOps([single.opId]);
                      }
                    }
                  } else {
                    throw singleErr;
                  }
                }
              }
              await refreshPendingOps();
              continue;
            }
            throw batchErr;
          }
          if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) return resultsMap;
          batch.forEach(op => attempted.add(op.opId));

          const batchById = new Map(batch.map((op) => [op.opId, op]));
          const settleIds: string[] = [];
          const conflictAnnotations: AnnotationRecord[] = [];
          for (const item of res.results) {
            resultsMap.set(item.opId, item);
            opResultsRef.current.set(item.opId, item);
            let canSettle = true;
            if (item.status === 'conflict' || item.status === 'rejected') {
              hasUnresolved = true;
              const origOp = batchById.get(item.opId);
              if (origOp && !localStore.saveRejectedOp(origOp, item.status === 'rejected' ? item.message : item.code)) {
                canSettle = false;
              }
              if (item.status === 'conflict' && item.serverEntity && typeof item.serverEntity === 'object' && 'id' in item.serverEntity && 'writeback' in item.serverEntity) {
                conflictAnnotations.push(item.serverEntity as AnnotationRecord);
              }
            }
            if (canSettle) settleIds.push(item.opId);
          }
          if (conflictAnnotations.length > 0) {
            setServerAnnotations((prev) => {
              const map = new Map(prev.map((a) => [a.id, a]));
              for (const entity of conflictAnnotations) map.set(entity.id, entity);
              return [...map.values()];
            });
          }
          await localStore.removeQueuedOps(settleIds);
          await refreshPendingOps();
        }
        if (attempted.size) await pullIncrementalSync();
        if (hasUnresolved && revision === sessionRevision.current) {
          setOfflineBanner('部分改动触发版本冲突或已被拒绝，已同步服务器最新状态，请检查当前批注。');
        } else if (attempted.size && revision === sessionRevision.current) {
          setOfflineBanner(null);
        }
      } catch (err) {
        if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) return resultsMap;
        if (err instanceof ApiClientError && (err.status === 401 || err.code === 'DEVICE_REVOKED')) {
          await endSession(true);
        } else if (err instanceof ApiClientError) {
          setOfflineBanner(`同步失败（HTTP ${err.status} ${err.code}）：${err.message}`);
          for (const op of currentBatch) {
            const rejectedItem: OpResultItem = {
              opId: op.opId,
              status: 'rejected',
              code: 'INVALID_REQUEST',
              message: `HTTP ${err.status} ${err.code}: ${err.message}`,
            };
            resultsMap.set(op.opId, rejectedItem);
            opResultsRef.current.set(op.opId, rejectedItem);
          }
          // Never discard unsynced user edits without first persisting a durable recovery copy.
          if (err.status === 400) {
            const archivedIds = currentBatch
              .filter((op) => localStore.saveRejectedOp(op, `HTTP 400 ${err.code}: ${err.message}`))
              .map((op) => op.opId);
            if (archivedIds.length > 0) {
              await localStore.removeQueuedOps(archivedIds);
              await refreshPendingOps();
            }
          }
        } else {
          setOfflineBanner('离线模式：批注与进度已暂存本机，恢复联网后自动同步');
        }
      } finally {
        flushPromiseRef.current = null;
      }
      return resultsMap;
    })();

    flushPromiseRef.current = run;
    return run;
  }, [pullIncrementalSync, refreshPendingOps, endSession]);

  const bootstrapSessionData = useCallback(async () => {
    const revision = sessionRevision.current;
    try {
      const health = await api.health();
      if (revision === sessionRevision.current) setVapidPublicKey(health.vapidPublicKey ?? null);
    } catch {
      // ignore
    }

    try {
      const snap = await api.exportSnapshot();
      if (revision !== sessionRevision.current) return;
      if (localStore.isLocked()) await localStore.wipeSessionCacheKeepOutbox();
      if (revision !== sessionRevision.current) return;
      localStore.startSession();
      const previous = localStore.session();
      applyAccountSnapshot(snap);
      await refreshPendingOps();
      setAuthState('authed');
      const { from, to } = getDateRangeLast90Days();
      try {
        const ed = await api.editions(from, to);
        if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) return;
        setEditions(ed.editions);
        if (ed.editions.length > 0) {
          setSelectedDate((cur) => cur ?? ed.editions[0].issueDate);
        }
        await localStore.saveEditions(ed);
      } catch {
        const cachedEd = await localStore.loadEditions();
        if (revision !== sessionRevision.current || !localStore.isSessionCurrent(previous)) return;
        if (cachedEd) {
          setEditions(cachedEd.editions);
          if (cachedEd.editions.length > 0) setSelectedDate((cur) => cur ?? cachedEd.editions[0].issueDate);
        }
      }
      await flushOutbox();
    } catch (err) {
      if (revision !== sessionRevision.current) return;
      if (err instanceof ApiClientError && (err.status === 401 || err.code === 'DEVICE_REVOKED')) {
        await endSession(true);
      } else {
        // 尝试离线恢复
        const [cachedSnap, cachedEd] = await Promise.all([localStore.loadSnapshot(), localStore.loadEditions()]);
        if (revision !== sessionRevision.current) return;
        if (!localStore.isLocked() && cachedSnap && cachedEd) {
          applyAccountSnapshot(cachedSnap);
          await refreshPendingOps();
          setEditions(cachedEd.editions);
          if (cachedEd.editions.length > 0) setSelectedDate(cachedEd.editions[0].issueDate);
          setAuthState('authed');
          setOfflineBanner('当前离线：正在展示本机已缓存版面与笔记');
        } else {
          setAuthState('unauthed');
        }
      }
    }
  }, [applyAccountSnapshot, flushOutbox, refreshPendingOps, endSession]);

  useEffect(() => {
    bootstrapSessionData();
  }, [bootstrapSessionData]);

  // 将权威服务器记录与本机尚未确认的队列操作分离叠加，防止旧增量同步覆写本地未提交改动
  const annotations = useMemo(() => {
    const map = new Map<string, AnnotationRecord>(serverAnnotations.map((a) => [a.id, a]));
    for (const op of pendingOps) {
      const p = op.payload;
      if (p.type === 'annotation.upsert') {
        const prev = map.get(p.id);
        const nowIso = new Date().toISOString();
        const nextRev = Math.max(prev?.rev ?? 0, p.baseRev) + 1;
        const base = {
          id: p.id,
          docId: p.docId,
          noteText: p.noteText,
          rev: nextRev,
          deletedAt: null,
          createdAt: prev?.createdAt ?? nowIso,
          updatedAt: nowIso,
          writeback: {
            jobId: prev?.writeback.jobId ?? null,
            targetRev: nextRev,
            status: 'pending' as const,
            blockedReason: null,
            conflictLocalLine: null,
            localLineByteHash: null,
            remoteCommitSha: null,
            updatedAt: nowIso,
          },
        };
        map.set(
          p.id,
          p.kind === 'highlight' && p.anchor
            ? { ...base, kind: 'highlight', anchor: p.anchor }
            : { ...base, kind: 'doc_note', anchor: null }
        );
      } else if (p.type === 'annotation.delete') {
        const prev = map.get(p.id);
        if (prev) {
          const nowIso = new Date().toISOString();
          const nextRev = Math.max(prev.rev, p.baseRev) + 1;
          map.set(p.id, {
            ...prev,
            rev: nextRev,
            deletedAt: nowIso,
            updatedAt: nowIso,
            writeback: {
              ...prev.writeback,
              targetRev: nextRev,
              status: 'pending',
              blockedReason: null,
              updatedAt: nowIso,
            },
          });
        }
      }
    }
    return [...map.values()];
  }, [serverAnnotations, pendingOps]);

  const hasPendingWritebacks = useMemo(
    () => pendingOps.length > 0 || serverAnnotations.some((a) => hasActiveWriteback(a)),
    [pendingOps.length, serverAnnotations]
  );

  useEffect(() => {
    if (authState !== 'authed') return;
    const syncNow = () => {
      flushOutbox().then(() => pullIncrementalSync());
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') syncNow();
    };
    window.addEventListener('online', syncNow);
    window.addEventListener('focus', syncNow);
    document.addEventListener('visibilitychange', onVis);

    let timer: number | undefined;
    if (hasPendingWritebacks) {
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible' && navigator.onLine) {
          pullIncrementalSync();
        }
      }, 15_000);
    }
    return () => {
      window.removeEventListener('online', syncNow);
      window.removeEventListener('focus', syncNow);
      document.removeEventListener('visibilitychange', onVis);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [authState, hasPendingWritebacks, flushOutbox, pullIncrementalSync]);

  useEffect(() => {
    if (authState !== 'authed') return;
    if (route.view === 'notes' || route.view === 'reader') {
      pullIncrementalSync();
    }
  }, [authState, route.view, route.view === 'reader' ? route.docId : null, pullIncrementalSync]);

  const dispatchOp = useCallback(
    async (payload: ClientOpEnvelope['payload']): Promise<MutationResult> => {
      const op: ClientOpEnvelope = { opId: createUlid(), payload };
      try {
        await localStore.enqueueOp(op);
        await refreshPendingOps();
        let results = await flushOutbox();
        if (!results.has(op.opId) && !opResultsRef.current.has(op.opId)) {
          results = await flushOutbox();
        }
        const outcome = results.get(op.opId) ?? opResultsRef.current.get(op.opId);
        if (!outcome) return { ok: true, offline: true };
        if (outcome.status === 'applied' || outcome.status === 'replayed') return { ok: true };
        if (outcome.status === 'conflict') {
          return {
            ok: false,
            conflict: true,
            message: '该批注已在其他端更新，已自动刷新服务器版本，请核对后重试。',
          };
        }
        if (outcome.status === 'rejected') {
          return { ok: false, message: outcome.message || '操作被服务器拒绝' };
        }
        return { ok: false, message: '操作未生效，请重试。' };
      } catch {
        if (!localStore.isLocked()) setOfflineBanner('本机未能保存这项改动，请检查存储空间后重试。');
        return { ok: false, message: '本机未能保存这项改动，请检查存储空间后重试。' };
      }
    },
    [flushOutbox, refreshPendingOps]
  );

  const docIndexMap = useMemo(() => {
    const m = new Map<string, DocSummary>();
    for (const day of editions) {
      for (const col of Object.values(day.columns)) {
        for (const grp of [col.claudeGroup, col.gptGroup, col.geminiSupplementGroup]) {
          for (const d of [...grp.primaries, ...grp.deepReadings]) m.set(d.docId, d);
        }
      }
    }
    return m;
  }, [editions]);

  const annotationCountMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of annotations) {
      if (!a.deletedAt) m.set(a.docId, (m.get(a.docId) ?? 0) + 1);
    }
    return m;
  }, [annotations]);

  const latestEdition = editions.find((e) => e.issueDate === selectedDate) ?? editions[0] ?? null;

  const handleToggleRead = useCallback(
    (docId: string, isRead: boolean) => {
      const cur = readMap.get(docId);
      const baseRev = cur?.readRev ?? 0;
      setReadMap((prev) => {
        const next = new Map(prev);
        next.set(docId, {
          docId,
          isRead,
          readAt: isRead ? new Date().toISOString() : null,
          readRev: baseRev + 1,
          bookmarked: cur?.bookmarked ?? false,
          bookmarkRev: cur?.bookmarkRev ?? 0,
          paragraphIndex: cur?.paragraphIndex ?? 0,
          positionContentRev: cur?.positionContentRev ?? null,
          positionRev: cur?.positionRev ?? 0,
          updatedAt: new Date().toISOString(),
        });
        return next;
      });
      dispatchOp({ type: 'read.set', docId, isRead, baseRev });
    },
    [readMap, dispatchOp]
  );

  const handleToggleBookmark = useCallback(
    (docId: string, bookmarked: boolean) => {
      const cur = readMap.get(docId);
      const baseRev = cur?.bookmarkRev ?? 0;
      setReadMap((prev) => {
        const next = new Map(prev);
        next.set(docId, {
          docId,
          isRead: cur?.isRead ?? false,
          readAt: cur?.readAt ?? null,
          readRev: cur?.readRev ?? 0,
          bookmarked,
          bookmarkRev: baseRev + 1,
          paragraphIndex: cur?.paragraphIndex ?? 0,
          positionContentRev: cur?.positionContentRev ?? null,
          positionRev: cur?.positionRev ?? 0,
          updatedAt: new Date().toISOString(),
        });
        return next;
      });
      dispatchOp({ type: 'bookmark.set', docId, bookmarked, baseRev });
    },
    [readMap, dispatchOp]
  );

  const handleUpdatePosition = useCallback(
    (docId: string, paragraphIndex: number, contentRev: string) => {
      const cur = readMap.get(docId);
      const baseRev = cur?.positionRev ?? 0;
      dispatchOp({ type: 'position.set', docId, paragraphIndex, contentRev, baseRev });
    },
    [readMap, dispatchOp]
  );

  const runSerializedAnnOp = useCallback((key: string, task: () => Promise<MutationResult>): Promise<MutationResult> => {
    const existing = inFlightAnnOpsRef.current.get(key);
    if (existing) return existing;
    const p = task().finally(() => {
      if (inFlightAnnOpsRef.current.get(key) === p) {
        inFlightAnnOpsRef.current.delete(key);
      }
    });
    inFlightAnnOpsRef.current.set(key, p);
    return p;
  }, []);

  const handleUpsertAnnotation = useCallback(
    async (args: {
      id?: string;
      docId: string;
      kind: 'highlight' | 'doc_note';
      anchor: TextQuoteAnchor | null;
      noteText: string;
      baseRev: number;
    }): Promise<MutationResult> => {
      const id = args.id ?? createUlid();
      return runSerializedAnnOp(`upsert:${id}`, () =>
        dispatchOp(
          args.kind === 'highlight' && args.anchor
            ? { type: 'annotation.upsert', id, docId: args.docId, kind: 'highlight', anchor: args.anchor, noteText: args.noteText, baseRev: args.baseRev }
            : { type: 'annotation.upsert', id, docId: args.docId, kind: 'doc_note', anchor: null, noteText: args.noteText, baseRev: args.baseRev }
        )
      );
    },
    [dispatchOp, runSerializedAnnOp]
  );

  const handleDeleteAnnotation = useCallback(
    async (ann: AnnotationRecord): Promise<MutationResult> => {
      return runSerializedAnnOp(`delete:${ann.id}`, () =>
        dispatchOp({ type: 'annotation.delete', id: ann.id, docId: ann.docId, baseRev: ann.rev })
      );
    },
    [dispatchOp, runSerializedAnnOp]
  );

  const handleResolveConflict = useCallback(
    async (
      ann: AnnotationRecord,
      resolution: 'keep_app' | 'keep_local_as_manual' | 'abort_writeback'
    ): Promise<MutationResult> => {
      const wb = ann.writeback as AnnotationRecord['writeback'] & { conflictVersion?: number };
      if (!wb.jobId || wb.status !== 'conflict' || !wb.conflictVersion) {
        return { ok: false, message: '该冲突状态已变更，请刷新后重试。' };
      }
      return runSerializedAnnOp(`resolve:${ann.id}`, () =>
        dispatchOp({
          type: 'writeback.resolve_conflict',
          annotationId: ann.id,
          jobId: wb.jobId!,
          baseRev: ann.rev,
          conflictVersion: wb.conflictVersion!,
          localLinePresence: wb.localLineByteHash === null ? 'missing' : 'present',
          observedLocalLineByteHash: ann.writeback.localLineByteHash,
          resolution,
        })
      );
    },
    [dispatchOp, runSerializedAnnOp]
  );

  if (authState === 'checking') {
    return <div className="dp-empty" style={{ paddingTop: 120 }}>正在开启私人阅报室…</div>;
  }

  if (authState === 'unauthed') {
    return <AuthGate onAuthenticated={bootstrapSessionData} />;
  }

  return (
    <div className="dp-shell">
      {offlineBanner && (
        <div style={{ background: 'var(--ink-primary)', color: 'var(--bg-page)', fontSize: 12, textAlign: 'center', padding: '6px 12px' }}>
          {offlineBanner}
        </div>
      )}

      {route.view === 'frontpage' && (
        <header className="dp-masthead">
          <div className="dp-masthead-top">
            <span>{latestEdition ? `EDITION · ${latestEdition.issueDate}` : 'EDITION · ARCHIVE'}</span>
            <span>DISPATCH 18:30 BJT</span>
          </div>
          <div className="dp-masthead-brand">
            <h1>THE DAILY PRESS</h1>
            <div className="dp-masthead-sub">每日三报 · 严肃编辑部合刊</div>
          </div>
          <div className="dp-masthead-bar">
            <div className="dp-status-strip">
              {latestEdition && (
                <>
                  <span className="dp-dot-badge col-art">
                    <i className="dp-dot" /> 艺指 {latestEdition.columns.art.readyPrimaryCount}/3
                  </span>
                  <span className="dp-dot-badge col-news">
                    <i className="dp-dot" /> 新知 {latestEdition.columns.news.readyPrimaryCount}/3
                  </span>
                  <span className="dp-dot-badge col-study">
                    <i className="dp-dot" /> 学习 {latestEdition.columns.study.readyPrimaryCount}/3
                  </span>
                </>
              )}
            </div>
            <div className="dp-actions">
              <button type="button" className="dp-btn" onClick={() => navigate({ view: 'review' })}>
                🃏 复习与回顾
              </button>
              <button type="button" className="dp-btn" onClick={() => setSearchOpen(true)}>检索</button>
              <button type="button" className="dp-btn" onClick={() => navigate({ view: 'notes' })}>
                笔记 ({annotations.filter((a) => !a.deletedAt).length})
              </button>
              <button type="button" className="dp-btn" onClick={() => setTheme(theme === 'paper' ? 'ink' : 'paper')}>
                {theme === 'paper' ? '墨夜' : '暖纸'}
              </button>
              <button type="button" className="dp-btn" onClick={() => setSettingsOpen(true)}>设置与配对</button>
            </div>
          </div>
        </header>
      )}

      {route.view === 'frontpage' && (
        <FrontpageView
          editions={editions}
          selectedDate={selectedDate}
          onSelectDate={setSelectedDate}
          onOpenDoc={(docId, sideDocId) => navigate({ view: 'reader', docId, sideDocId })}
          readMap={readMap}
          annotationCountMap={annotationCountMap}
        />
      )}

      {route.view === 'reader' && (
        <ReaderView
          docId={route.docId}
          initialSideDocId={route.sideDocId}
          readState={readMap.get(route.docId)}
          annotations={annotations}
          onBack={() => navigate({ view: 'frontpage' })}
          onNavigateDoc={(docId, sideDocId) => navigate({ view: 'reader', docId, sideDocId })}
          onToggleRead={handleToggleRead}
          onToggleBookmark={handleToggleBookmark}
          onUpdatePosition={handleUpdatePosition}
          onUpsertAnnotation={handleUpsertAnnotation}
          onDeleteAnnotation={handleDeleteAnnotation}
          onResolveConflict={handleResolveConflict}
          onRefreshSync={pullIncrementalSync}
        />
      )}

      {route.view === 'digest' && (
        <DigestView
          digestId={route.digestId}
          onBack={() => navigate({ view: 'frontpage' })}
          onOpenDoc={(docId) => navigate({ view: 'reader', docId })}
        />
      )}

      {route.view === 'notes' && (
        <NotesView
          annotations={annotations}
          readMap={readMap}
          docIndexMap={docIndexMap}
          onOpenDoc={(docId) => navigate({ view: 'reader', docId })}
          onUpsertAnnotation={handleUpsertAnnotation}
          onDeleteAnnotation={handleDeleteAnnotation}
          onResolveConflict={handleResolveConflict}
          onRefreshSync={pullIncrementalSync}
          onBack={() => navigate({ view: 'frontpage' })}
        />
      )}

      {route.view === 'review' && (
        <ReviewView
          onBack={() => navigate({ view: 'frontpage' })}
          onOpenDoc={(docId) => navigate({ view: 'reader', docId })}
        />
      )}

      {/* 三星 S26 Ultra 单手底部导航栏 */}
      <nav className="dp-bottom-nav" aria-label="移动端主导航">
        <button type="button" className={route.view === 'frontpage' ? 'active' : ''} onClick={() => navigate({ view: 'frontpage' })}>
          <span>📰</span><span>头版</span>
        </button>
        <button type="button" className={route.view === 'review' ? 'active' : ''} onClick={() => navigate({ view: 'review' })}>
          <span>🃏</span><span>复习</span>
        </button>
        <button type="button" onClick={() => setSearchOpen(true)}>
          <span>🔍</span><span>检索</span>
        </button>
        <button type="button" className={route.view === 'notes' ? 'active' : ''} onClick={() => navigate({ view: 'notes' })}>
          <span>✎</span><span>笔记</span>
        </button>
        <button type="button" onClick={() => setSettingsOpen(true)}>
          <span>⚙</span><span>设置</span>
        </button>
      </nav>

      {searchOpen && (
        <SearchModal
          onClose={() => setSearchOpen(false)}
          onSelectDoc={(docId) => navigate({ view: 'reader', docId })}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          theme={theme}
          fontSize={fontSize}
          vapidPublicKey={vapidPublicKey}
          onChangeTheme={setTheme}
          onChangeFontSize={setFontSize}
          onClose={() => setSettingsOpen(false)}
          onLoggedOut={endSession}
        />
      )}
    </div>
  );
};
