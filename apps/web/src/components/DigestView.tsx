import React, { useEffect, useState } from 'react';
import type { DigestDetail } from '@daily-reader/contract';
import { api } from '../lib/api.ts';

interface DigestViewProps {
  digestId: string;
  onBack: () => void;
  onOpenDoc: (docId: string) => void;
}

const COL_TITLE: Record<string, string> = { art: '艺术指导', news: '新知', study: '学习' };

export const DigestView: React.FC<DigestViewProps> = ({ digestId, onBack, onOpenDoc }) => {
  const [digest, setDigest] = useState<DigestDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .digest(digestId)
      .then((d) => {
        if (!active) return;
        setDigest(d);
        api.markDigestOpen(digestId).catch(() => undefined);
      })
      .catch((err) => active && setError(err instanceof Error ? err.message : '加载汇总期号失败'));
    return () => {
      active = false;
    };
  }, [digestId]);

  if (error) {
    return (
      <div className="dp-empty">
        <p>{error}</p>
        <button type="button" className="dp-btn" onClick={onBack}>返回今日头版</button>
      </div>
    );
  }
  if (!digest) return <div className="dp-empty">正在载入 18:30 滚动晚报汇总…</div>;

  return (
    <div style={{ maxWidth: 820, width: '100%', margin: '0 auto', padding: '22px 20px 64px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingBottom: 14, borderBottom: '2px solid var(--rule-strong)' }}>
        <div>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ink-muted)' }}>
            EVENING DISPATCH · {digest.localDate} {digest.slot}
          </div>
          <h1 style={{ fontFamily: 'var(--font-serif)', fontSize: 24, margin: '4px 0 0' }}>
            本期滚动新到 {digest.items.length} 篇
          </h1>
        </div>
        <button type="button" className="dp-btn" onClick={onBack}>← 返回头版</button>
      </div>

      <div style={{ marginTop: 16 }}>
        {digest.items.map((item) => (
          <div key={item.docId} className={`dp-pair-card col-${item.column}`}>
            <div className="dp-source-tag">
              {COL_TITLE[item.column]} · {item.source.toUpperCase()} · {item.issueDate}
            </div>
            {item.deleted ? (
              <div className="dp-pending-slot">{item.title}（原稿已移除）</div>
            ) : (
              <button type="button" className="dp-entry-btn" onClick={() => onOpenDoc(item.docId)}>
                <h3 className="dp-entry-title">{item.title}</h3>
                {item.excerpt && <p className="dp-entry-excerpt">{item.excerpt}</p>}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
