import React, { useEffect, useMemo, useState } from 'react';
import type { AnnotationRecord, DocSummary, ReadStateRecord, TextQuoteAnchor } from '@daily-reader/contract';
import type { MutationResult } from '../App.tsx';
import { api } from '../lib/api.ts';
import {
  formatBlockedReason,
  formatWritebackStatus,
  needsDeleteAttention,
} from '../lib/writebackLabels.ts';

interface NotesViewProps {
  annotations: AnnotationRecord[];
  readMap: Map<string, ReadStateRecord>;
  docIndexMap: Map<string, DocSummary>;
  onOpenDoc: (docId: string) => void;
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
  onBack: () => void;
}

export const NotesView: React.FC<NotesViewProps> = ({
  annotations,
  readMap,
  docIndexMap,
  onOpenDoc,
  onUpsertAnnotation,
  onDeleteAnnotation,
  onResolveConflict,
  onRefreshSync,
  onBack,
}) => {
  const [tab, setTab] = useState<'notes' | 'deleted' | 'bookmarks'>('notes');
  const [exporting, setExporting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [editingAnn, setEditingAnn] = useState<AnnotationRecord | null>(null);
  const [editText, setEditText] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const activeNotes = useMemo(
    () => annotations.filter((a) => !a.deletedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [annotations]
  );

  const deletedPendingNotes = useMemo(
    () => annotations.filter((a) => needsDeleteAttention(a)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [annotations]
  );

  const bookmarkedIds = useMemo(
    () =>
      [...readMap.values()]
        .filter((r) => r.bookmarked)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [readMap]
  );

  useEffect(() => {
    if (!editingAnn) return;
    const latest = annotations.find((a) => a.id === editingAnn.id);
    if (!latest || latest.deletedAt) {
      setEditingAnn(null);
    } else if (latest.rev !== editingAnn.rev) {
      setEditingAnn(latest);
    }
  }, [annotations, editingAnn]);

  async function handleExportJson() {
    setExporting(true);
    try {
      const snap = await api.exportSnapshot();
      const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `daily-reader-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      setExporting(false);
    }
  }

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await onRefreshSync();
    } finally {
      setRefreshing(false);
    }
  }

  function openEditModal(ann: AnnotationRecord) {
    setEditingAnn(ann);
    setEditText(ann.noteText);
    setEditError(null);
    setConfirmDeleteId(null);
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingAnn || !editText.trim()) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      const latest = annotations.find((a) => a.id === editingAnn.id) ?? editingAnn;
      const res = await onUpsertAnnotation({
        id: latest.id,
        docId: latest.docId,
        kind: latest.kind,
        anchor: latest.kind === 'highlight' ? latest.anchor : null,
        noteText: editText.trim(),
        baseRev: latest.rev,
      });
      if (!res.ok) {
        setEditError(res.message || '保存失败，请重试。');
        return;
      }
      setEditingAnn(null);
      setFeedback('批注已更新，待 W1 插件写回同步。');
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleConfirmDelete(ann: AnnotationRecord) {
    setDeletingId(ann.id);
    setFeedback(null);
    try {
      const latest = annotations.find((a) => a.id === ann.id) ?? ann;
      const res = await onDeleteAnnotation(latest);
      if (!res.ok) {
        setFeedback(res.message || '删除失败，请重试。');
        return;
      }
      setConfirmDeleteId(null);
      if (editingAnn?.id === ann.id) setEditingAnn(null);
      setFeedback('已删除批注；点击 Obsidian 底部 DailyPress 即可立即从原笔记无损移除。');
    } finally {
      setDeletingId(null);
    }
  }

  async function handleConflictAction(
    ann: AnnotationRecord,
    resolution: 'keep_app' | 'keep_local_as_manual' | 'abort_writeback'
  ) {
    setFeedback(null);
    const res = await onResolveConflict(ann, resolution);
    if (!res.ok) {
      setFeedback(res.message || '冲突处理失败，请刷新后重试。');
    } else {
      setFeedback('已提交冲突处理指令。');
    }
  }

  return (
    <div style={{ maxWidth: 880, width: '100%', margin: '0 auto', padding: '22px 20px 80px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, paddingBottom: 14, borderBottom: '2px solid var(--rule-strong)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" className="dp-btn" onClick={onBack}>← 头版</button>
          <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 22, margin: 0 }}>批注与收藏夹</h1>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <div className="dp-binary-switch">
            <button type="button" className={tab === 'notes' ? 'active' : ''} onClick={() => setTab('notes')}>
              全部批注 ({activeNotes.length})
            </button>
            {deletedPendingNotes.length > 0 && (
              <button type="button" className={tab === 'deleted' ? 'active' : ''} onClick={() => setTab('deleted')}>
                删除同步 ({deletedPendingNotes.length})
              </button>
            )}
            <button type="button" className={tab === 'bookmarks' ? 'active' : ''} onClick={() => setTab('bookmarks')}>
              收藏篇目 ({bookmarkedIds.length})
            </button>
          </div>
          <button type="button" className="dp-btn" onClick={handleRefresh} disabled={refreshing}>
            {refreshing ? '同步中…' : '↻ 刷新'}
          </button>
          <button type="button" className="dp-btn" onClick={handleExportJson} disabled={exporting}>
            {exporting ? '导出中…' : '导出备份 JSON'}
          </button>
        </div>
      </div>

      {feedback && (
        <div className="dp-toast-bar" style={{ marginTop: 12 }}>
          <span>{feedback}</span>
          <button type="button" className="dp-btn dp-btn-ghost" onClick={() => setFeedback(null)}>关闭</button>
        </div>
      )}

      <div style={{ marginTop: 18 }}>
        {tab === 'notes' ? (
          activeNotes.length === 0 ? (
            <div className="dp-empty">尚无批注记录。阅读任意日报时划选文字或点击「写批注」即可添加。</div>
          ) : (
            activeNotes.map((ann) => {
              const doc = docIndexMap.get(ann.docId);
              const isHighlight = ann.kind === 'highlight';
              const reasonText = formatBlockedReason(ann.writeback.blockedReason);
              const confirming = confirmDeleteId === ann.id;
              const deleting = deletingId === ann.id;

              return (
                <div key={ann.id} className={`dp-note-card ${isHighlight ? 'dp-note-card-hl' : 'dp-note-card-doc'}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className={`dp-kind-badge ${isHighlight ? 'hl' : 'doc'}`}>
                        {isHighlight ? '正文划线' : '整篇批注'}
                      </span>
                      <button
                        type="button"
                        className="dp-entry-btn"
                        style={{ padding: 0, width: 'auto' }}
                        onClick={() => onOpenDoc(ann.docId)}
                      >
                        <strong style={{ fontFamily: 'var(--font-serif)', fontSize: 15 }}>
                          {doc?.title ?? `文档 ${ann.docId.slice(0, 10)}…`}
                        </strong>
                      </button>
                    </div>
                    <span className={`dp-wb-chip dp-wb-${ann.writeback.status}`} style={{ flexShrink: 0, fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {formatWritebackStatus(ann)}
                      {reasonText ? `（${reasonText}）` : ''}
                    </span>
                  </div>

                  {isHighlight && <div className="dp-note-quote">「{ann.anchor.exact}」</div>}
                  <div className="dp-note-text">{ann.noteText}</div>

                  {ann.writeback.status === 'conflict' && (
                    <div className="dp-alert" style={{ marginTop: 8 }}>
                      <div>检测到 Obsidian 本地修改了该行：{ann.writeback.conflictLocalLine ?? '（本地行已移除）'}</div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                        <button type="button" className="dp-btn dp-btn-primary" onClick={() => handleConflictAction(ann, 'keep_app')}>
                          以 App 版本覆盖写回
                        </button>
                        <button type="button" className="dp-btn" onClick={() => handleConflictAction(ann, 'keep_local_as_manual')}>
                          保留本地为手写行
                        </button>
                        <button type="button" className="dp-btn" onClick={() => handleConflictAction(ann, 'abort_writeback')}>
                          仅留云端（放弃写回）
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="dp-note-footer">
                    <span>{ann.updatedAt.slice(0, 16).replace('T', ' ')} · rev {ann.rev}</span>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <button type="button" className="dp-btn" onClick={() => onOpenDoc(ann.docId)}>
                        打开原文
                      </button>
                      <button type="button" className="dp-btn" onClick={() => openEditModal(ann)}>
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
          )
        ) : tab === 'deleted' ? (
          deletedPendingNotes.length === 0 ? (
            <div className="dp-empty">暂无等待移除或冲突的已删除批注。</div>
          ) : (
            deletedPendingNotes.map((ann) => {
              const doc = docIndexMap.get(ann.docId);
              const reasonText = formatBlockedReason(ann.writeback.blockedReason);
              return (
                <div key={ann.id} className="dp-note-card dp-note-card-deleted">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                    <button
                      type="button"
                      className="dp-entry-btn"
                      style={{ padding: 0, width: 'auto' }}
                      onClick={() => onOpenDoc(ann.docId)}
                    >
                      <strong style={{ fontFamily: 'var(--font-serif)', fontSize: 15 }}>
                        {doc?.title ?? `文档 ${ann.docId.slice(0, 10)}…`}
                      </strong>
                    </button>
                    <span className={`dp-wb-chip dp-wb-${ann.writeback.status}`} style={{ flexShrink: 0, fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                      {formatWritebackStatus(ann)}
                      {reasonText ? `（${reasonText}）` : ''}
                    </span>
                  </div>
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
                    <span>删除于 {ann.deletedAt?.slice(0, 16).replace('T', ' ')}</span>
                    <span>rev {ann.rev}</span>
                  </div>
                </div>
              );
            })
          )
        ) : bookmarkedIds.length === 0 ? (
          <div className="dp-empty">尚无收藏篇目。</div>
        ) : (
          bookmarkedIds.map((rs) => {
            const doc = docIndexMap.get(rs.docId);
            return (
              <div key={rs.docId} className="dp-pair-card">
                <button type="button" className="dp-entry-btn" onClick={() => onOpenDoc(rs.docId)}>
                  <div className="dp-entry-title" style={{ fontSize: 16 }}>
                    ★ {doc?.title ?? `文档 ${rs.docId}`}
                  </div>
                  {doc?.excerpt && <p className="dp-entry-excerpt">{doc.excerpt}</p>}
                </button>
                <div className="dp-entry-meta">
                  <span>{doc?.issueDate ?? ''}</span>
                  <span>{rs.isRead ? '已读' : '未读'}</span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 笔记页内嵌编辑弹窗 */}
      {editingAnn && (
        <div className="dp-backdrop" onClick={() => setEditingAnn(null)}>
          <div className="dp-modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <div className="dp-modal-header">
              <h2>编辑批注</h2>
              <button type="button" className="dp-btn" onClick={() => setEditingAnn(null)}>关闭</button>
            </div>
            <form className="dp-modal-body" onSubmit={handleSaveEdit}>
              {editingAnn.kind === 'highlight' && (
                <div className="dp-note-card dp-note-card-hl" style={{ marginBottom: 12 }}>
                  <div className="dp-note-quote" style={{ marginBottom: 0 }}>「{editingAnn.anchor.exact}」</div>
                </div>
              )}
              {editError && <div className="dp-alert" style={{ marginBottom: 10 }}>{editError}</div>}
              <textarea
                className="dp-textarea"
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                autoFocus
                required
                maxLength={4000}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                <div>
                  {confirmDeleteId === editingAnn.id ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="dp-btn dp-btn-danger-solid"
                        disabled={deletingId === editingAnn.id}
                        onClick={() => handleConfirmDelete(editingAnn)}
                      >
                        {deletingId === editingAnn.id ? '删除中…' : '确认删除'}
                      </button>
                      <button type="button" className="dp-btn" onClick={() => setConfirmDeleteId(null)}>取消</button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="dp-btn dp-btn-danger"
                      onClick={() => setConfirmDeleteId(editingAnn.id)}
                    >
                      删除这条批注
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="dp-btn" onClick={() => setEditingAnn(null)}>取消</button>
                  <button type="submit" className="dp-btn dp-btn-primary" disabled={savingEdit || !editText.trim()}>
                    {savingEdit ? '保存中…' : '保存修改'}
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
