import { isSafeVaultRepoPath, sha256Hex } from '@daily-reader/contract';
import type { StudyDeck, StudyFlashcard, StudyFlashcardExtraction } from '@daily-reader/contract';

export const FLASHCARD_EXTRACT_VERSION = 'study_v1';

export function studyDeckForPath(path: string): StudyDeck | null {
  if (!isSafeVaultRepoPath(path)) return null;
  const match = /^学习日报\/(?:(金融|美学|哲学)\/卡片|日语\/单词)\/.+\.md$/.exec(path);
  return match ? (match[1] as StudyDeck | undefined) ?? '日语' : null;
}

function markdownLines(body: string) {
  let fence: string | null = null;
  let comment = false;
  return body.split(/\r\n|\n|\r/).map(raw => {
    if (fence) {
      const end = /^ {0,3}([\x60~]+)\s*$/.exec(raw)?.[1];
      if (end && end.length >= fence.length && end === fence[0].repeat(end.length)) fence = null;
      return '';
    }
    const openFence = !comment && /^ {0,3}(\x60{3,}|~{3,})/.exec(raw)?.[1];
    if (openFence) {
      fence = openFence;
      return '';
    }
    let line = '';
    let remainder = raw;
    while (remainder) {
      const marker = comment ? '-->' : '<!--';
      const pos = remainder.indexOf(marker);
      if (!comment) line += pos < 0 ? remainder : remainder.slice(0, pos);
      if (pos < 0) break;
      comment = !comment;
      remainder = remainder.slice(pos + marker.length);
    }
    return /^(?: {4}|\t)/.test(line) ? '' : line;
  });
}

export async function extractStudyFlashcards(repoPath: string, bodyMd: string, docId: string): Promise<StudyFlashcardExtraction> {
  const cards: StudyFlashcard[] = [];
  const diagnostics: StudyFlashcardExtraction['diagnostics'] = [];
  const deck = studyDeckForPath(repoPath);
  if (!deck) return { cards, diagnostics };
  const lines = markdownLines(bodyMd);
  if (!lines.some(line => /(?:^|[\s(])#flashcards\/[^\s#]+/u.test(line.replace(/(\x60+).*?\1/g, '')))) {
    return { cards, diagnostics };
  }

  const unique = new Map<string, { front: string; back: string; extra: string | null; line: number }>();
  const ambiguous = new Set<string>();
  const tables = new Set<number>();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i - 1].includes('|') || !/^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(lines[i])) continue;
    tables.add(i - 1);
    for (let row = i; row < lines.length && lines[row].includes('|'); row++) tables.add(row);
  }
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (tables.has(i) || /^[|#]/.test(text) || text.includes('\0') || text.includes(':::') || text.includes('://') || /^例[：:]/.test(text)) continue;
    const match = /^(.+?)::(.+)$/.exec(text);
    const front = match?.[1].trim();
    const back = match?.[2].trim();
    if (!front || !back) continue;
    const normalized = front.normalize('NFKC').replace(/\s+/gu, ' ').trim();
    if (!normalized) continue;
    const first = unique.get(normalized);
    if (first) {
      diagnostics.push({ code: 'DUPLICATE_FRONT', line: i + 1, firstLine: first.line });
      ambiguous.add(normalized);
      continue;
    }
    let next = i + 1;
    while (next < lines.length && !lines[next].trim()) next++;
    const extra = /^例[：:]\s*(.*)$/.exec(lines[next]?.trim() ?? '')?.[1].trim() || null;
    unique.set(normalized, { front, back, extra, line: i + 1 });
  }
  for (const [normalized, { front, back, extra }] of unique) {
    if (ambiguous.has(normalized)) continue;
    const [id, revision] = await Promise.all([sha256Hex(normalized), sha256Hex([front, back, extra ?? ''].join('\0'))]);
    cards.push({ cardId: FLASHCARD_EXTRACT_VERSION + ':' + docId + ':' + id.slice(0, 32), docId, deck,
      lang: deck === '日语' ? 'ja-JP' : 'zh-CN', front, back, extra, cardRev: revision.slice(0, 16), sortOrder: cards.length });
  }
  return { cards, diagnostics };
}
