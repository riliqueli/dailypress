import { parseDocument } from 'yaml';
import {
  buildCanonicalText, concatBytes, isPodcastTranscriptPath, isValidHttpsUrl, segmentForSearch,
  sha256Hex, stripManagedBlockBytes, SEARCH_NORM_VERSION
} from '@daily-reader/contract';
import type { ColumnKey, DocKind, DocLinkItem, PairStatus, SourceKey } from '@daily-reader/contract';

export const ROOTS = { 艺术指导日报: 'art', 新知日报: 'news', 学习日报: 'study' } as const;
export const PRIMARY_KINDS = new Set<DocKind>(['issue', 'supplement', 'deep_claude', 'deep_gpt', 'deep_self']);
export const PARSER_VERSION = 'parser_v1';
export class VaultContentError extends Error {}
const utf8 = new TextEncoder();
const deepSources = { deep_claude: 'claude', deep_gpt: 'gpt', deep_self: 'gemini' } as const;
type RawLink = Pick<DocLinkItem, 'occurrenceIdx' | 'rawTarget' | 'heading' | 'alias'>;

export type RemoteBlock =
  | { blockStatus: 'none' | 'corrupt'; blockEol: null; eofFlag: null; lines: [] }
  | { blockStatus: 'valid'; blockEol: 'LF' | 'CRLF'; eofFlag: 0 | 1; lines: Array<{
      id: string; lineByteHash: string; lineContentHash: string
    }> };

export interface ParsedDocument {
  repoPath: string; baseName: string; column: ColumnKey; source: SourceKey; docKind: DocKind;
  issueDate: string | null; title: string; excerpt: string; bannerUrl: string | null; tags: string[];
  aliases: string[]; hasMath: boolean; hasCallout: boolean; hasTable: boolean; bodyMd: string;
  canonicalText: string; gitBlobSha: string; contentRev: string; displayRev: string; searchSig: string;
  links: RawLink[]; frontmatterLinks: RawLink[]; remoteBlock: RemoteBlock;
  ftsChunks: Array<{ title: string; body: string }>;
}

export interface ResolvedDocument extends Omit<ParsedDocument, 'links'> {
  docId: string; links: DocLinkItem[]; pairOfDocId: string | null; pairStatus: PairStatus; pairCandidates: string[];
}

export { extractStudyFlashcards, FLASHCARD_EXTRACT_VERSION, studyDeckForPath } from './studyFlashcards.ts';

export function classifyPath(repoPath: string) {
  if (isPodcastTranscriptPath(repoPath)) return null;
  if (!repoPath.endsWith('.md') || repoPath.length > 512 || /[\\\u0000-\u001f\u007f]|冲突|conflict/i.test(repoPath) ||
      repoPath.split('/').some(part => !part || part === '.' || part === '..' || part.endsWith(' ') || part.endsWith('.'))) return null;
  const parts = repoPath.split('/');
  const column = ROOTS[parts[0] as keyof typeof ROOTS];
  if (!column) return null;
  const baseName = parts.at(-1)!.slice(0, -3);
  const [, root, sub] = parts;
  let source: SourceKey = 'claude';
  let docKind: DocKind;
  if (root === 'Gemini_深度研读与补充') {
    source = 'gemini';
    const sections: Record<string, DocKind> = {
      '01-Claude日报深研': 'deep_claude', '04-GPT日报深研': 'deep_gpt',
      '02-补充日报': 'supplement', '03-补充日报深研': 'deep_self'
    };
    docKind = sections[sub] ?? 'meta';
  } else if (root.startsWith('GPT_')) {
    source = 'gpt';
    if (column === 'art') {
      docKind = sub === '每期总结' ? (/研究检查点/.test(baseName) ? 'meta' : 'issue') :
        parts.length === 3 ? 'meta' : 'card';
    } else {
      docKind = /^\d{4}-\d{2}-\d{2}\b/.test(baseName) ? 'issue' : 'meta';
    }
  } else {
    docKind = root === '01-日报' || root === '复习' ? 'issue' :
      root === '00-索引' || root === '00-课程大纲' || parts.length === 2 ? 'meta' : 'card';
  }
  return { baseName, column, source, docKind };
}

export function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function dateIn(value: unknown) {
  if (typeof value !== 'string') return null;
  return [...value.matchAll(/\d{4}-\d{2}-\d{2}/g)].map(match => match[0]).find(isCalendarDate) ?? null;
}

function stringList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.filter((item): item is string => typeof item === 'string')
    .map(item => item.trim()).filter(Boolean))].slice(0, 100);
}

function extractLinks(markdown: string): RawLink[] {
  const clean = markdown.replace(/^[ \t]*(~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, '')
    .replace(/\x60{3}[\s\S]*?\x60{3}/g, '');
  const links: RawLink[] = [];
  for (const match of clean.matchAll(/(?<!\\)!?\[\[([^\]\r\n]+)\]\]/g)) {
    const [target, ...aliases] = match[1].split('|');
    // Obsidian escapes the alias pipe inside Markdown table cells.
    const destination = aliases.length ? target.replace(/\\$/, '') : target;
    const [name, ...headings] = destination.split('#');
    const rawTarget = name.trim();
    const heading = headings.join('#').trim() || null;
    if (rawTarget || heading) links.push({
      occurrenceIdx: links.length, rawTarget, heading, alias: aliases.join('|').trim() || null
    });
  }
  return links;
}

export async function gitBlobSha(bytes: Uint8Array) {
  const data = concatBytes(utf8.encode('blob ' + bytes.byteLength + '\0'), bytes);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', data as BufferSource)),
    n => n.toString(16).padStart(2, '0')).join('');
}

export function searchWord(word: string) {
  const lower = word.toLowerCase();
  if (lower === 'drb0sep') return 'drb0litsep';
  return /^drb0(?:litsep|esc[a-z0-9]*)$/.test(lower) ? 'drb0esc' + lower : lower;
}

export function segmentSearchText(text: string) {
  // Escape the escape spelling itself so a literal word cannot share the boundary alias.
  return segmentForSearch(text.normalize('NFKC').replace(/\bdrb0(?:litsep|esc[a-z0-9]*)\b/gi, searchWord));
}

export function chunkSearch(title: string, body: string): ParsedDocument['ftsChunks'] {
  const kindLimit = 12288;
  const titleTokens = segmentSearchText(title).split(' ').filter(Boolean);
  const cappedTitle: string[] = [];
  let titleBytes = 0;
  for (const token of titleTokens) {
    const size = utf8.encode(token).length + 1;
    if (titleBytes + size > 1536) break;
    cappedTitle.push(token);
    titleBytes += size;
  }
  const tokens = segmentSearchText(body).split(' ').filter(Boolean).map(token =>
    utf8.encode(token).length > 512 ? 'drb0sep' : token);
  const sizes = tokens.map(token => utf8.encode(token).length + 1);
  const titleSeg = cappedTitle.join(' ');
  if (!tokens.length) return [{ title: titleSeg, body: '' }];
  const chunks: ParsedDocument['ftsChunks'] = [];
  let start = 0;
  while (start < tokens.length) {
    let size = titleBytes;
    let end = start;
    for (; end < tokens.length && size + sizes[end] <= kindLimit; end++) size += sizes[end];
    chunks.push({ title: titleSeg, body: tokens.slice(start, end).join(' ') });
    if (end === tokens.length) break;
    start = Math.max(start + 1, end - 16);
  }
  return chunks;
}

export async function parseVaultMarkdown(repoPath: string, bytes: Uint8Array): Promise<ParsedDocument | null> {
  const cls = classifyPath(repoPath);
  if (!cls) return null;
  const stripped = stripManagedBlockBytes(bytes);
  let raw: string;
  try { raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new VaultContentError('Invalid UTF-8'); }
  const clean = stripped.ok ? new TextDecoder('utf-8', { fatal: true }).decode(stripped.strippedBytes) : raw;
  if (/<!--\s*daily-reader\s*:|^[^\n]* \^dr-[0-7][0-9A-HJKMNP-TV-Z]{25}[ \t]*$/im.test(clean)) {
    throw new VaultContentError('Corrupt or unowned managed block');
  }
  const yamlMatch = clean.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const bodyMd = yamlMatch ? clean.slice(yamlMatch[0].length) : clean;
  let meta: Record<string, unknown> = {};
  if (yamlMatch?.[1]) {
    try {
      const doc = parseDocument(yamlMatch[1], { uniqueKeys: false });
      const parsed: unknown = doc.toJS({ maxAliasCount: 20 });
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch { /* A broken metadata header does not prevent reading the body. */ }
  }
  const issueDate = dateIn(meta.date) ?? dateIn(meta.日期) ?? dateIn(cls.baseName) ??
    dateIn(bodyMd.split('\n', 15).join('\n')) ??
    Object.values(meta).map(dateIn).find(Boolean) ?? null;
  const title = (typeof meta.title === 'string' && meta.title.trim()) ||
    bodyMd.match(/^#[ \t]+(.+)$/m)?.[1]?.trim() || cls.baseName;
  const canonicalText = buildCanonicalText(bodyMd);
  const excerpt = Array.from(canonicalText.split('\n').find((line, index) => index > 0 && line.trim() !== '') ??
    canonicalText).slice(0, 220).join('');
  const tags = stringList(meta.tags);
  const aliases = stringList(meta.aliases ?? meta.alias);
  const bannerUrl = isValidHttpsUrl(meta.banner) ? meta.banner as string : null;
  const links = extractLinks(bodyMd);
  const flags = {
    hasMath: /\$\$|\$(?:[^\s$\r\n][^$\r\n]*)\$/.test(bodyMd),
    hasCallout: /^>[ \t]*\[!/m.test(bodyMd),
    hasTable: /^\|.+\|[ \t]*$/m.test(bodyMd)
  };
  const [blob, contentRev, displayRev, searchSig] = await Promise.all([
    gitBlobSha(bytes), sha256Hex(canonicalText),
    sha256Hex(JSON.stringify([repoPath, title, issueDate, tags, aliases, bannerUrl, bodyMd, flags])),
    sha256Hex(JSON.stringify([SEARCH_NORM_VERSION, segmentSearchText(title), segmentSearchText(canonicalText)]))
  ]);
  let remoteBlock: RemoteBlock = { blockStatus: stripped.ok ? 'none' : 'corrupt', blockEol: null, eofFlag: null, lines: [] };
  if (stripped.ok && Array.isArray(stripped.inspected.lines) && stripped.inspected.status === 'valid') {
    remoteBlock = { blockStatus: 'valid', blockEol: stripped.inspected.eol!, eofFlag: stripped.inspected.eofFlag!,
      lines: await Promise.all(stripped.inspected.lines.map(async line => ({
        id: line.id, lineContentHash: await sha256Hex(line.rawLineNoEol), lineByteHash: await sha256Hex(line.rawLineWithEol)
      }))) };
  }
  return { repoPath, ...cls, issueDate, title, excerpt, bannerUrl, tags, aliases, ...flags, bodyMd, canonicalText,
    links, frontmatterLinks: extractLinks(yamlMatch?.[1] ?? ''), gitBlobSha: blob, contentRev, displayRev, searchSig,
    remoteBlock, ftsChunks: chunkSearch(title, canonicalText) };
}

type Member = Pick<ParsedDocument, 'repoPath' | 'baseName' | 'aliases' | 'column' | 'source' | 'docKind' | 'issueDate'> & { docId: string };
type Pair = { pairOfDocId: string | null; pairStatus: PairStatus; pairCandidates: string[] };
const indexed = (path: string) => path.replace(/\.md$/i, '').replace(/\\/g, '/').normalize('NFC');
const dirname = (path: string) => path.slice(0, path.lastIndexOf('/'));

export class VaultLinkIndex {
  readonly #paths = new Map<string, Member[]>();
  readonly #names = new Map<string, Member[]>();
  readonly #issues = new Map<string, Member[]>();
  readonly documents: readonly Member[];
  constructor(documents: readonly Member[]) {
    this.documents = documents;
    for (const doc of documents) {
      this.add(this.#paths, indexed(doc.repoPath), doc);
      for (const name of new Set([doc.baseName, ...doc.aliases].map(indexed))) this.add(this.#names, name, doc);
      if (doc.issueDate && (doc.docKind === 'issue' || doc.docKind === 'supplement')) {
        this.add(this.#issues, [doc.column, doc.source, doc.docKind, doc.issueDate].join(':'), doc);
      }
    }
  }
  private add(map: Map<string, Member[]>, key: string, doc: Member) {
    const values = map.get(key);
    if (values) values.push(doc);
    else map.set(key, [doc]);
  }
  candidates(from: Member, raw: string): Member[] {
    if (!raw) return [from];
    const name = indexed(raw).replace(/^\//, '');
    const col = from.repoPath.split('/')[0];
    const relative = dirname(from.repoPath).split('/');
    for (const part of name.split('/')) {
      if (part === '..') relative.pop();
      else if (part !== '.') relative.push(part);
    }
    for (const key of [name, relative.join('/'), col + '/' + name]) {
      const exact = this.#paths.get(key);
      if (exact?.length) return exact;
    }
    const candidates = this.#names.get(name.split('/').at(-1)!) ?? [];
    if (candidates.length <= 1) return candidates;
    const narrower = [
      candidates.filter(doc => indexed(doc.repoPath).endsWith('/' + name) && name.includes('/')),
      candidates.filter(doc => dirname(doc.repoPath) === dirname(from.repoPath)),
      candidates.filter(doc => doc.column === from.column && doc.source === from.source),
      candidates.filter(doc => doc.column === from.column)
    ];
    return narrower.find(items => items.length === 1) ?? candidates;
  }
  link(from: Member, raw: RawLink): DocLinkItem {
    const candidates = this.candidates(from, raw.rawTarget);
    if (!candidates.length) return { ...raw, status: 'missing' };
    if (candidates.length === 1) return { ...raw, status: 'resolved', targetDocId: candidates[0].docId };
    return { ...raw, status: 'ambiguous', candidateDocIds: candidates.map(doc => doc.docId).sort() };
  }
  pair(doc: Member, links: readonly RawLink[]): Pair {
    if (!(doc.docKind in deepSources)) return { pairStatus: 'none', pairOfDocId: null, pairCandidates: [] };
    const source = deepSources[doc.docKind as keyof typeof deepSources];
    const kind = source === 'gemini' ? 'supplement' : 'issue';
    for (const link of links) {
      const candidates = this.candidates(doc, link.rawTarget).filter(other =>
        other.column === doc.column && other.source === source && other.docKind === kind);
      if (candidates.length === 1) return { pairStatus: 'resolved', pairOfDocId: candidates[0].docId, pairCandidates: [] };
      if (candidates.length > 1) return { pairStatus: 'ambiguous', pairOfDocId: null,
        pairCandidates: candidates.map(other => other.docId).sort() };
    }
    const exact = this.#issues.get([doc.column, source, kind, doc.issueDate].join(':')) ?? [];
    if (exact.length === 1) return { pairStatus: 'resolved', pairOfDocId: exact[0].docId, pairCandidates: [] };
    return { pairStatus: exact.length ? 'ambiguous' : 'missing', pairOfDocId: null,
      pairCandidates: exact.map(other => other.docId).sort() };
  }
}

export async function resolveRelations(doc: Member & Pick<ParsedDocument, 'links' | 'frontmatterLinks' | 'displayRev'>, index: VaultLinkIndex) {
  const links = doc.links.map(link => index.link(doc, link));
  const pair = index.pair(doc, [...doc.frontmatterLinks, ...doc.links]);
  const displayRev = await sha256Hex(JSON.stringify([doc.displayRev, links, pair]));
  return { links, ...pair, displayRev };
}

export async function resolveDocument(doc: ParsedDocument, docId: string, index: VaultLinkIndex): Promise<ResolvedDocument> {
  return { ...doc, docId, ...await resolveRelations({ ...doc, docId }, index) };
}
