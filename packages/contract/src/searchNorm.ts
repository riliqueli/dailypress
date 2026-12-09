/**
 * 三方唯一共用中文逐字切分 + 不可碰撞隔断词元规范器（search_norm_v1）
 * 以及锚点基准规范纯文本生成器（canonical_text_v1）
 */

import { SEARCH_BOUNDARY_TOKEN } from './index.ts';

const RESERVED_ESCAPE_RE = /\bdrb0sep\b/gi;
const HAN_CHAR_RE = /\p{Script=Han}/u;
const WORD_CHAR_RE = /[A-Za-z0-9]/;

/**
 * 生成锚点基准规范纯文本（与前端选区映射 1:1 共享）：
 * 仅对剥离 Frontmatter 和托管区块后的正文做轻量确定性去噪，保持 UTF-16 偏移稳定。
 */
export function buildCanonicalText(bodyMd: string): string {
  return bodyMd
    .replace(/\r\n/g, '\n')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]|#]+)(?:#([^\]]+))?\]\]/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s*\[![^\]]+\]\s*/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[*_~`]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 索引端与查询端共用的分词流：
 * - 先将原文中偶然出现的保留字面 `drb0sep` 替换为不碰撞转义 `drb0litsep`；
 * - 每个 Han 汉字独立作为一个 token；
 * - 连续 ASCII 字母/数字保留为整词（小写）；
 * - 空白、标点、换行与非词字符合并为单个保留隔断词元 `drb0sep`（绝不让跨标点短语误命中）。
 */
export function segmentForSearch(rawText: string): string {
  const nfkc = rawText.normalize('NFKC').replace(RESERVED_ESCAPE_RE, 'drb0litsep');
  const tokens: string[] = [];
  let latinBuf = '';
  let lastWasBoundary = true; // 开头不输出前导 boundary

  const flushLatin = () => {
    if (latinBuf.length > 0) {
      tokens.push(latinBuf.toLowerCase());
      latinBuf = '';
      lastWasBoundary = false;
    }
  };

  for (const ch of nfkc) {
    if (WORD_CHAR_RE.test(ch)) {
      latinBuf += ch;
    } else if (HAN_CHAR_RE.test(ch)) {
      flushLatin();
      tokens.push(ch);
      lastWasBoundary = false;
    } else {
      flushLatin();
      if (!lastWasBoundary) {
        tokens.push(SEARCH_BOUNDARY_TOKEN);
        lastWasBoundary = true;
      }
    }
  }
  flushLatin();
  if (tokens.length > 0 && tokens[tokens.length - 1] === SEARCH_BOUNDARY_TOKEN) {
    tokens.pop();
  }
  return tokens.join(' ');
}

/**
 * 构造安全的 FTS5 MATCH 绑定串：
 * - 用户输入的多个以空白/标点分隔的片段转为 AND 连接的精确短语；
 * - 每个短语内部所有 token 逐个用双引号包裹，杜绝用户注入 FTS5 运算符（OR / NOT / NEAR / 星号 / 冒号）。
 */
export function buildSafeFtsMatchQuery(userQuery: string, maxTokens = 24): string | null {
  const trimmed = userQuery.trim();
  if (!trimmed) return null;
  const segmented = segmentForSearch(trimmed);
  if (!segmented) return null;

  const phraseGroups = segmented
    .split(SEARCH_BOUNDARY_TOKEN)
    .map((g) => g.trim().split(/\s+/).filter(Boolean))
    .filter((arr) => arr.length > 0);

  if (phraseGroups.length === 0) return null;

  const phrases: string[] = [];
  let tokenBudget = maxTokens;
  for (const group of phraseGroups) {
    if (tokenBudget <= 0) break;
    const sliced = group.slice(0, tokenBudget);
    tokenBudget -= sliced.length;
    if (sliced.length === 1) {
      phrases.push(`"${sliced[0].replace(/"/g, '""')}"`);
    } else {
      phrases.push(`"${sliced.map((t) => t.replace(/"/g, '""')).join(' ')}"`);
    }
  }
  return phrases.length > 0 ? phrases.join(' AND ') : null;
}

/**
 * 在原始展示纯文本中定位搜索命中区间，返回相对于 snippet 本身的 UTF-16 半开区间 [start, end)
 */
export function buildSnippetAndRanges(
  canonicalText: string,
  userQuery: string,
  radius = 60
): { snippet: string; matchRanges: Array<[number, number]> } {
  const cleanTerms = userQuery
    .normalize('NFKC')
    .trim()
    .split(/[\s\p{P}\p{S}]+/u)
    .map((s) => s.trim())
    .filter(Boolean);

  if (cleanTerms.length === 0) {
    return { snippet: canonicalText.slice(0, radius * 2), matchRanges: [] };
  }

  const lowerText = canonicalText.toLowerCase();
  let firstIdx = -1;
  for (const term of cleanTerms) {
    const idx = lowerText.indexOf(term.toLowerCase());
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }

  const start = firstIdx === -1 ? 0 : Math.max(0, firstIdx - radius);
  const end = Math.min(canonicalText.length, (firstIdx === -1 ? 0 : firstIdx) + radius * 2);
  const prefixEllipsis = start > 0 ? '…' : '';
  const suffixEllipsis = end < canonicalText.length ? '…' : '';
  const core = canonicalText.slice(start, end);
  const snippet = `${prefixEllipsis}${core}${suffixEllipsis}`;
  const lowerSnippet = snippet.toLowerCase();

  const rawRanges: Array<[number, number]> = [];
  for (const term of cleanTerms) {
    const lt = term.toLowerCase();
    let pos = 0;
    while (pos < lowerSnippet.length) {
      const idx = lowerSnippet.indexOf(lt, pos);
      if (idx === -1) break;
      rawRanges.push([idx, idx + lt.length]);
      pos = idx + lt.length;
    }
  }

  rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const r of rawRanges) {
    if (merged.length === 0 || r[0] > merged[merged.length - 1][1]) {
      merged.push([r[0], r[1]]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], r[1]);
    }
  }
  return { snippet, matchRanges: merged };
}
