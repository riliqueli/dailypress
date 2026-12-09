import React, { useState } from 'react';
import type { ColumnKey, SearchHit, SourceKey } from '@daily-reader/contract';
import { api, ApiClientError } from '../lib/api.ts';

interface SearchModalProps {
  onClose: () => void;
  onSelectDoc: (docId: string) => void;
}

const COL_LABELS: Record<ColumnKey, string> = { art: '艺术指导', news: '新知', study: '学习' };

function renderHighlightedSnippet(hit: SearchHit): React.ReactNode {
  if (!hit.matchRanges || hit.matchRanges.length === 0) return hit.snippet;
  const parts: React.ReactNode[] = [];
  let pos = 0;
  hit.matchRanges.forEach(([start, end], i) => {
    if (start > pos) parts.push(<span key={`t-${i}`}>{hit.snippet.slice(pos, start)}</span>);
    parts.push(
      <mark key={`m-${i}`} style={{ background: 'var(--highlight-bg)', color: 'inherit', padding: '0 2px' }}>
        {hit.snippet.slice(start, end)}
      </mark>
    );
    pos = end;
  });
  if (pos < hit.snippet.length) parts.push(<span key="tail">{hit.snippet.slice(pos)}</span>);
  return parts;
}

export const SearchModal: React.FC<SearchModalProps> = ({ onClose, onSelectDoc }) => {
  const [q, setQ] = useState('');
  const [column, setColumn] = useState<ColumnKey | ''>('');
  const [source, setSource] = useState<SourceKey | ''>('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runSearch(cursor: string | null = null) {
    if (!q.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.search({ q: q.trim(), column, source, cursor });
      setHits((prev) => (cursor ? [...prev, ...res.hits] : res.hits));
      setNextCursor(res.nextCursor);
      setSearched(true);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : '检索失败');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="dp-backdrop" onClick={onClose}>
      <div className="dp-modal" onClick={(e) => e.stopPropagation()}>
        <div className="dp-modal-header">
          <h2>全库中文检索</h2>
          <button type="button" className="dp-btn" onClick={onClose}>关闭</button>
        </div>

        <div className="dp-modal-body">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              runSearch(null);
            }}
            style={{ display: 'flex', gap: 8, marginBottom: 10 }}
          >
            <input
              className="dp-input"
              placeholder="搜关键词、术语、作品名（如：剪影构图、光影层次、WACC）…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              autoFocus
            />
            <button type="submit" className="dp-btn dp-btn-primary" style={{ flexShrink: 0 }} disabled={loading}>
              {loading ? '检索中…' : '检索'}
            </button>
          </form>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <select className="dp-btn" value={column} onChange={(e) => setColumn(e.target.value as ColumnKey | '')}>
              <option value="">全部专栏</option>
              <option value="art">艺术指导日报</option>
              <option value="news">新知日报</option>
              <option value="study">学习日报</option>
            </select>
            <select className="dp-btn" value={source} onChange={(e) => setSource(e.target.value as SourceKey | '')}>
              <option value="">全部来源</option>
              <option value="claude">Claude</option>
              <option value="gpt">Codex / GPT</option>
              <option value="gemini">Gemini</option>
            </select>
          </div>

          {error && <div className="dp-alert">{error}</div>}

          {searched && hits.length === 0 && !loading && (
            <div className="dp-empty">未检索到匹配篇目，可尝试换词或放宽筛选。</div>
          )}

          {hits.map((hit) => (
            <div key={hit.docId} className={`dp-pair-card col-${hit.column}`}>
              <div className="dp-source-tag">
                {COL_LABELS[hit.column]} · {hit.source.toUpperCase()} {hit.issueDate ? `· ${hit.issueDate}` : ''}
              </div>
              <button
                type="button"
                className="dp-entry-btn"
                onClick={() => {
                  onSelectDoc(hit.docId);
                  onClose();
                }}
              >
                <div className="dp-entry-title" style={{ fontSize: 15.5 }}>{hit.title}</div>
                <p className="dp-entry-excerpt" style={{ WebkitLineClamp: 2 }}>
                  {renderHighlightedSnippet(hit)}
                </p>
              </button>
            </div>
          ))}

          {nextCursor && (
            <button
              type="button"
              className="dp-btn"
              style={{ width: '100%', marginTop: 12 }}
              onClick={() => runSearch(nextCursor)}
              disabled={loading}
            >
              加载更多结果
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
