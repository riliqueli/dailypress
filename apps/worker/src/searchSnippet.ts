import { SEARCH_BOUNDARY_TOKEN } from '@daily-reader/contract';
import { searchWord } from '@daily-reader/parser';

interface OffsetToken { term: string; start: number; end: number; }
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const word = /^[A-Za-z0-9]$/;
const han = /^\p{Script=Han}$/u;

function tokensWithOffsets(text: string) {
  const tokens: OffsetToken[] = [];
  let term = '', start = 0, end = 0;
  const flush = () => {
    if (!term) return;
    tokens.push({ term: searchWord(term), start, end });
    term = '';
  };
  for (const { segment, index } of graphemes.segment(text)) {
    const right = index + segment.length;
    for (const c of segment.normalize('NFKC')) {
      if (word.test(c)) {
        if (!term) start = index;
        term += c;
        end = right;
      } else {
        flush();
        if (han.test(c)) tokens.push({ term: c, start: index, end: right });
        else if (tokens.length && tokens.at(-1)?.term !== SEARCH_BOUNDARY_TOKEN) {
          tokens.push({ term: SEARCH_BOUNDARY_TOKEN, start: index, end: right });
        }
      }
    }
  }
  flush();
  return tokens;
}

export function snippetFor(text: string, phrases: string[]) {
  const tokens = tokensWithOffsets(text);
  const groups = phrases.map(phrase => phrase.split(' '));
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < tokens.length; i++) for (const phrase of groups) {
    if (phrase.every((term, n) => tokens[i+n]?.term === term)) {
      ranges.push([tokens[i].start, tokens[i+phrase.length-1].end]);
    }
  }
  let start = Math.max(0, (ranges[0]?.[0] ?? 0) - 65);
  let end = Math.min(text.length, Math.max(start + 155, ranges[0]?.[1] ?? 0));
  if (/[\uDC00-\uDFFF]/.test(text[start] ?? '')) start--;
  if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) end++;
  const prefix = start ? '…' : '';
  const snippet = prefix + text.slice(start, end) + (end < text.length ? '…' : '');
  const matchRanges: Array<[number, number]> = [];
  for (const [left, right] of ranges) {
    if (left < start || right > end) continue;
    const l = left - start + prefix.length, r = right - start + prefix.length;
    const prior = matchRanges.at(-1);
    if (prior && prior[1] >= l) prior[1] = Math.max(prior[1], r);
    else matchRanges.push([l, r]);
  }
  return { snippet, matchRanges };
}
