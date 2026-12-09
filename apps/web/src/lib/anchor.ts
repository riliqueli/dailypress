import type { TextQuoteAnchor } from '@daily-reader/contract';

export type AnchorMatchResult =
  | { ok: true; anchor: TextQuoteAnchor }
  | { ok: false; reason: 'empty' | 'too_long' | 'not_found' | 'ambiguous'; matchCount?: number };

export function compactContext(text: string): string {
  return text
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[\s|]+/g, '');
}

export function commonSuffixLen(a: string, b: string): number {
  let i = a.length - 1;
  let j = b.length - 1;
  let n = 0;
  while (i >= 0 && j >= 0 && a.charCodeAt(i) === b.charCodeAt(j)) {
    n++;
    i--;
    j--;
  }
  return n;
}

export function commonPrefixLen(a: string, b: string): number {
  const lim = Math.min(a.length, b.length);
  let n = 0;
  while (n < lim && a.charCodeAt(n) === b.charCodeAt(n)) {
    n++;
  }
  return n;
}

/**
 * 构建去除 Markdown 列表前缀、表格分隔行、管线符与空白的紧凑字符流，并保留每个字符回到 canonicalText 的精确 UTF-16 偏移。
 * 绝不修改 canonicalText 本身，因此完全兼容已上线的 D1 contentRev。
 */
function buildStructuralCompactMap(canonicalText: string): {
  compact: string;
  starts: number[];
  ends: number[];
} {
  const skip = new Uint8Array(canonicalText.length);
  let pos = 0;
  while (pos < canonicalText.length) {
    let nl = canonicalText.indexOf('\n', pos);
    if (nl === -1) nl = canonicalText.length;
    const line = canonicalText.slice(pos, nl);
    if (/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line)) {
      for (let k = pos; k < nl; k++) skip[k] = 1;
    } else {
      const mList = line.match(/^\s*(?:[-*+]|\d+[.)])\s+/);
      if (mList) {
        for (let k = pos; k < pos + mList[0].length; k++) skip[k] = 1;
      }
    }
    pos = nl + 1;
  }

  let compact = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < canonicalText.length; i++) {
    if (skip[i]) continue;
    const ch = canonicalText[i];
    if (/\s/.test(ch) || ch === '|') continue;
    compact += ch;
    starts.push(i);
    ends.push(i + 1);
  }
  return { compact, starts, ends };
}

function makeValidatedAnchor(
  canonicalText: string,
  contentRev: string,
  start: number,
  end: number
): TextQuoteAnchor | null {
  if (!/^[a-f0-9]{64}$/.test(contentRev)) return null;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > 600_000) {
    return null;
  }
  const exact = canonicalText.slice(start, end);
  if (exact.trim().length === 0 || exact.length > 1000 || end - start !== exact.length) {
    return null;
  }
  const prefix = canonicalText.slice(Math.max(0, start - 32), start).slice(-256);
  const suffix = canonicalText.slice(end, Math.min(canonicalText.length, end + 32)).slice(0, 256);
  return {
    contentRev,
    exact,
    prefix,
    suffix,
    startUtf16: start,
    endUtf16: end,
  };
}

function pickBestCanonicalCandidate(
  candidates: Array<{ start: number; end: number }>,
  canonicalText: string,
  contentRev: string,
  contextBefore: string,
  contextAfter: string,
  relativeRatio?: number
): AnchorMatchResult {
  const valid = candidates
    .filter((c) => c.start >= 0 && c.end > c.start && c.end <= 600_000 && c.end - c.start <= 1000)
    .filter((c) => canonicalText.slice(c.start, c.end).trim().length > 0);

  if (valid.length === 0) return { ok: false, reason: 'not_found' };
  if (valid.length === 1) {
    const anchor = makeValidatedAnchor(canonicalText, contentRev, valid[0].start, valid[0].end);
    return anchor ? { ok: true, anchor } : { ok: false, reason: 'too_long' };
  }

  const ctxBefore = compactContext(contextBefore);
  const ctxAfter = compactContext(contextAfter);
  const scored = valid.map((c) => {
    const candBefore = compactContext(canonicalText.slice(Math.max(0, c.start - 96), c.start));
    const candAfter = compactContext(canonicalText.slice(c.end, Math.min(canonicalText.length, c.end + 96)));
    const bScore = ctxBefore ? commonSuffixLen(candBefore, ctxBefore) : 0;
    const aScore = ctxAfter ? commonPrefixLen(candAfter, ctxAfter) : 0;
    const ratioDist =
      typeof relativeRatio === 'number' && canonicalText.length > 0
        ? Math.abs(c.start / canonicalText.length - relativeRatio)
        : 1;
    return { ...c, score: bScore + aScore, ratioDist };
  });

  scored.sort((a, b) => b.score - a.score || a.ratioDist - b.ratioDist);
  const [first, second] = scored;

  const clearlyBetterContext = first.score >= 2 && first.score > second.score;
  const clearlyBetterPosition =
    typeof relativeRatio === 'number' &&
    first.score === second.score &&
    first.ratioDist + 0.08 < second.ratioDist;

  if (clearlyBetterContext || clearlyBetterPosition) {
    const anchor = makeValidatedAnchor(canonicalText, contentRev, first.start, first.end);
    return anchor ? { ok: true, anchor } : { ok: false, reason: 'too_long' };
  }
  return { ok: false, reason: 'ambiguous', matchCount: valid.length };
}

/**
 * 基于文档规范纯文本构造 TextQuoteAnchor（与后端 contentRev 对齐，防 DOM 改版失效）：
 * - 第一层：空白规范化精确查找 + 上下文消歧（支持重复短语）；
 * - 第二层：结构容错紧凑对齐（跨列表项 `- `/`1. `、表格 `|`、加粗/链接/双链边界），严格回切 canonicalText 精确 UTF-16 偏移；
 * - 绝不静默降级为整篇批注，失败或仍有歧义时返回明确原因供 UI 提示用户。
 */
export function buildAnchorFromSelection(
  canonicalText: string,
  contentRev: string,
  selectedText: string,
  contextBefore = '',
  contextAfter = '',
  relativeRatio?: number
): AnchorMatchResult {
  const exact = selectedText.replace(/\s+/g, ' ').trim();
  if (!exact) return { ok: false, reason: 'empty' };
  if (exact.length > 1000) return { ok: false, reason: 'too_long' };

  const offsets: Array<{ start: number; end: number }> = [];
  let normalized = '';
  for (const match of canonicalText.matchAll(/\s+|\S/g)) {
    normalized += /^\s/.test(match[0]) ? ' ' : match[0];
    offsets.push({ start: match.index, end: match.index + match[0].length });
  }

  const tier1: Array<{ start: number; end: number }> = [];
  let searchFrom = 0;
  while (searchFrom <= normalized.length - exact.length) {
    const hit = normalized.indexOf(exact, searchFrom);
    if (hit < 0) break;
    tier1.push({
      start: offsets[hit].start,
      end: offsets[hit + exact.length - 1].end,
    });
    searchFrom = hit + 1;
  }

  if (tier1.length > 0) {
    return pickBestCanonicalCandidate(tier1, canonicalText, contentRev, contextBefore, contextAfter, relativeRatio);
  }

  const compactQuery = compactContext(exact);
  if (compactQuery.length < 2) return { ok: false, reason: 'not_found' };

  const { compact, starts, ends } = buildStructuralCompactMap(canonicalText);
  const maxSpan = Math.min(1000, Math.max(Math.ceil(exact.length * 1.8) + 32, exact.length + 64));
  const tier2: Array<{ start: number; end: number }> = [];
  let cFrom = 0;
  while (cFrom <= compact.length - compactQuery.length) {
    const hit = compact.indexOf(compactQuery, cFrom);
    if (hit < 0) break;
    const rawStart = starts[hit];
    const rawEnd = ends[hit + compactQuery.length - 1];
    if (rawEnd - rawStart <= maxSpan) {
      tier2.push({ start: rawStart, end: rawEnd });
    }
    cFrom = hit + 1;
  }

  if (tier2.length > 0) {
    return pickBestCanonicalCandidate(tier2, canonicalText, contentRev, contextBefore, contextAfter, relativeRatio);
  }

  return { ok: false, reason: 'not_found' };
}
