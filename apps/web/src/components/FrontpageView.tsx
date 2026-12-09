import React, { useState } from 'react';
import type {
  AnnotationRecord,
  ColumnEditionGroup,
  ColumnKey,
  DocSummary,
  EditionDay,
  PairedEntryGroup,
  ReadStateRecord,
} from '@daily-reader/contract';

const COLUMN_META: Record<ColumnKey, { kicker: string; title: string; cls: string }> = {
  art: { kicker: 'ARTS & DIRECTION', title: '艺术指导日报', cls: 'col-art' },
  news: { kicker: 'WORLD & MEMES', title: '新知日报', cls: 'col-news' },
  study: { kicker: 'SYSTEMATIC STUDIES', title: '学习日报', cls: 'col-study' },
};

interface FrontpageViewProps {
  editions: EditionDay[];
  selectedDate: string | null;
  onSelectDate: (date: string) => void;
  onOpenDoc: (docId: string, pairDocId?: string | null) => void;
  readMap: Map<string, ReadStateRecord>;
  annotationCountMap: Map<string, number>;
}

const EditorialBanner: React.FC<{ url: string | null; column: ColumnKey; fallbackTitle: string }> = ({
  url,
  column,
  fallbackTitle,
}) => {
  const [failed, setFailed] = useState(false);
  const meta = COLUMN_META[column];

  if (!url || failed) {
    return (
      <div className={`dp-banner-box ${meta.cls}`}>
        <div className="dp-banner-typographic">
          <span>{meta.kicker}</span>
          <strong>{fallbackTitle}</strong>
        </div>
      </div>
    );
  }

  return (
    <div className={`dp-banner-box ${meta.cls}`}>
      <img
        src={url}
        alt={fallbackTitle}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    </div>
  );
};

function formatDateLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00+08:00`);
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${iso.slice(5)} ${weekdays[d.getDay()] ?? ''}`;
}

export const FrontpageView: React.FC<FrontpageViewProps> = ({
  editions,
  selectedDate,
  onSelectDate,
  onOpenDoc,
  readMap,
  annotationCountMap,
}) => {
  if (editions.length === 0) {
    return (
      <div className="dp-empty">
        <p style={{ fontSize: 18 }}>暂未检索到已入库期刊</p>
        <p style={{ fontSize: 13 }}>请在完成初始同步或等待今日 18:30 滚动出刊后刷新。</p>
      </div>
    );
  }

  const currentDay = editions.find((e) => e.issueDate === selectedDate) ?? editions[0];

  const renderGroup = (
    label: string,
    group: PairedEntryGroup,
    deepLabel: string
  ) => {
    const hasAny = group.primaries.length > 0 || group.deepReadings.length > 0;
    if (!hasAny) {
      return (
        <div className="dp-pair-card">
          <div className="dp-source-tag">{label}</div>
          <div className="dp-pending-slot">本期尚未送达</div>
        </div>
      );
    }

    const firstDeepId = group.deepReadings[0]?.docId ?? null;
    const renderPrimary = (doc: DocSummary) => {
      const rs = readMap.get(doc.docId);
      const annCount = annotationCountMap.get(doc.docId) ?? 0;
      return (
        <div key={doc.docId} style={{ marginBottom: group.primaries.length > 1 ? 10 : 0 }}>
          <button
            type="button"
            className="dp-entry-btn"
            onClick={() => onOpenDoc(doc.docId, firstDeepId)}
          >
            <h3 className="dp-entry-title">{doc.title}</h3>
            {doc.excerpt && <p className="dp-entry-excerpt">{doc.excerpt}</p>}
          </button>
          <div className="dp-entry-meta">
            <span className={`dp-read-pill ${rs?.isRead ? 'done' : ''}`}>
              {rs?.isRead ? '已读' : '未读'}
            </span>
            {rs?.bookmarked && <span>★ 已收藏</span>}
            {annCount > 0 && <span>✎ {annCount} 批注</span>}
            {doc.hasMath && <span>∑ 公式</span>}
          </div>
        </div>
      );
    };

    return (
      <div className="dp-pair-card">
        <div className="dp-source-tag">{label}</div>
        {group.primaries.length > 0 ? (
          group.primaries.map(renderPrimary)
        ) : (
          <div className="dp-pending-slot">原刊待入库（下方研读已就绪）</div>
        )}

        {group.deepReadings.length > 0 && (
          <div className="dp-deep-strip">
            {group.deepReadings.map((deep) => {
              const rs = readMap.get(deep.docId);
              const primaryId = group.primaries[0]?.docId ?? null;
              return (
                <button
                  key={deep.docId}
                  type="button"
                  className="dp-deep-link"
                  onClick={() => onOpenDoc(deep.docId, primaryId)}
                >
                  <span>
                    <strong style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, marginRight: 6 }}>
                      ⇄ {deepLabel}
                    </strong>
                    {deep.title}
                  </span>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--ink-muted)', flexShrink: 0 }}>
                    {rs?.isRead ? '✓' : '→'}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderColumn = (colKey: ColumnKey) => {
    const col: ColumnEditionGroup = currentDay.columns[colKey];
    const meta = COLUMN_META[colKey];
    const leadDoc =
      col.claudeGroup.primaries[0] ||
      col.gptGroup.primaries[0] ||
      col.geminiSupplementGroup.primaries[0] ||
      col.claudeGroup.deepReadings[0];

    return (
      <section key={colKey} className={`dp-col-section ${meta.cls}`}>
        <div className="dp-col-header">
          <div>
            <div className="dp-col-kicker">{meta.kicker}</div>
            <h2 className="dp-col-title">{meta.title}</h2>
          </div>
          <div className="dp-col-ratio">
            {col.readyPrimaryCount}/{col.expectedPrimaryCount} 刊
          </div>
        </div>

        <EditorialBanner
          url={leadDoc?.bannerUrl ?? null}
          column={colKey}
          fallbackTitle={leadDoc?.title ?? `${currentDay.issueDate} ${meta.title}`}
        />

        {renderGroup('CLAUDE 原刊', col.claudeGroup, 'Gemini 深研')}
        {renderGroup('CODEX · GPT 刊', col.gptGroup, 'Gemini 深研')}
        {renderGroup('GEMINI 补遗', col.geminiSupplementGroup, '自研提炼')}
      </section>
    );
  };

  return (
    <>
      <nav className="dp-date-strip-wrap" aria-label="往期日期切换">
        {editions.map((ed) => (
          <button
            key={ed.issueDate}
            type="button"
            className={`dp-date-chip ${ed.issueDate === currentDay.issueDate ? 'active' : ''}`}
            onClick={() => onSelectDate(ed.issueDate)}
          >
            {formatDateLabel(ed.issueDate)}
          </button>
        ))}
      </nav>

      <main className="dp-frontpage">
        {renderColumn('art')}
        {renderColumn('news')}
        {renderColumn('study')}
      </main>
    </>
  );
};
