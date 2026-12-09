import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import type { AnnotationRecord, DocLinkItem, DocumentDetail } from '@daily-reader/contract';
import {
  buildAnchorFromSelection,
  commonPrefixLen,
  commonSuffixLen,
  compactContext,
  type AnchorMatchResult,
} from './anchor.ts';

export { buildAnchorFromSelection, type AnchorMatchResult };

const CALLOUT_LABELS: Record<string, string> = {
  note: '编者按',
  tip: '方法提示',
  important: '关键要点',
  warning: '提示与边界',
  caution: '注意',
  quote: '引录',
  info: '背景',
  summary: '摘要',
  abstract: '提要',
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeExternalHref(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function extractMediaKind(href: string): string | null {
  try {
    const host = new URL(href).hostname.toLowerCase();
    if (host.includes('spotify.com')) return 'spotify';
    if (host.includes('music.apple.com') || host.includes('podcasts.apple.com')) return 'apple';
    if (host.includes('readwise.io')) return 'readwise';
    if (host.includes('youtube.com') || host.includes('youtu.be')) return 'youtube';
    if (host.includes('steampowered.com')) return 'steam';
    if (host.includes('github.com')) return 'github';
    return null;
  } catch {
    return null;
  }
}

let katexPromise: Promise<typeof import('katex')> | null = null;
async function loadKatex() {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => mod);
  }
  return katexPromise;
}

/**
 * 将 Markdown + Obsidian 双链/Callout/KaTeX 渲染为经过严格 DOMPurify 净化的安全 HTML。
 * 绝不渲染原始 HTML、iframe 或 javascript: 链接。
 */
export async function renderEditorialMarkdown(doc: DocumentDetail): Promise<string> {
  const linkQueue = [...doc.links];
  let linkCursor = 0;

  // 1) 在代码块外把 [[wikilink]] 替换为安全占位符，避免 Markdown 解析器误切管线符 |
  const placeholders = new Map<string, string>();
  let phIdx = 0;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('');

  const makePlaceholder = (html: string) => {
    const key = `DRPH${nonce}${phIdx++}END`;
    placeholders.set(key, html);
    return key;
  };

  // 去除与页眉重复的开头一级标题，让正文从导语干净接续头图
  const cleanedBody = doc.bodyMd.replace(/^\s*#\s+[^\r\n]+(?:\r?\n){1,2}/, (firstH1) => {
    const h1Text = firstH1.replace(/^\s*#\s+/, '').trim().replace(/[｜|：:\s（）()]/g, '');
    const titleNorm = doc.title.trim().replace(/[｜|：:\s（）()]/g, '');
    return h1Text === titleNorm || h1Text.includes(titleNorm) || titleNorm.includes(h1Text) ? '' : firstH1;
  });

  // 先隔离 fenced code blocks，不替换代码块内部的 [[...]] 或 $...$
  const codeBlocks: string[] = [];
  let source = cleanedBody.replace(/^[ \t]*(~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$|\x60{3}[\s\S]*?\x60{3}/gm, (m) => {
    const idx = codeBlocks.length;
    codeBlocks.push(m);
    return `DRCODEBLOCK${nonce}${idx}END`;
  });

  // 2) 若文档含数学公式，按需懒加载 KaTeX 渲染 $$...$$ 与 $...$（避开 $100 价格）
  if (doc.hasMath) {
    try {
      const katexMod = await loadKatex();
      const katex = katexMod.default || katexMod;
      source = source.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => {
        try {
          const rendered = katex.renderToString(expr.trim(), { displayMode: true, throwOnError: false, strict: false });
          return makePlaceholder(`<div class="ed-math-block">${rendered}</div>`);
        } catch {
          return _m;
        }
      });
      source = source.replace(/(^|[^\\$])\$([^$\r\n]+?)\$(?!\d)/g, (m, pre: string, expr: string) => {
        if (/^\s|\s$/.test(expr) || /^\d+([.,]\d+)?$/.test(expr.trim())) return m;
        try {
          const rendered = katex.renderToString(expr.trim(), { displayMode: false, throwOnError: false, strict: false });
          return `${pre}${makePlaceholder(`<span class="ed-math-inline">${rendered}</span>`)}`;
        } catch {
          return m;
        }
      });
    } catch {
      // KaTeX 加载失败时优雅退化为原文
    }
  }

  // 3) 解析 [[wikilink]] 对齐后端解析表 doc.links[]
  source = source.replace(/(?<!\\)!?\[\[([^\]\r\n]+)\]\]/g, (_m, inner: string) => {
    const [targetPart, ...aliases] = inner.split('|');
    const aliasPart = aliases.join('|');
    const target = aliases.length ? targetPart.replace(/\\$/, '') : targetPart;
    const [rawNote, ...headings] = target.split('#');
    const rawHeading = headings.join('#');
    const rawTarget = rawNote.trim();
    const displayLabel = (aliasPart?.trim() || (rawHeading ? `${rawTarget} · ${rawHeading.trim()}` : rawTarget));

    let matched: DocLinkItem | undefined = linkQueue[linkCursor];
    if (!matched || matched.rawTarget !== rawTarget) {
      const foundIdx = linkQueue.findIndex((item, i) => i >= linkCursor && item.rawTarget === rawTarget);
      if (foundIdx !== -1) {
        matched = linkQueue[foundIdx];
        linkCursor = foundIdx + 1;
      } else {
        matched = linkQueue.find((item) => item.rawTarget === rawTarget);
      }
    } else {
      linkCursor++;
    }

    if (matched?.status === 'resolved') {
      return makePlaceholder(
        `<button type="button" class="ed-wikilink ed-wikilink-resolved" data-doc-id="${escapeHtml(matched.targetDocId)}" data-heading="${escapeHtml(matched.heading || '')}">${escapeHtml(displayLabel)}</button>`
      );
    }
    if (matched?.status === 'ambiguous') {
      return makePlaceholder(
        `<button type="button" class="ed-wikilink ed-wikilink-ambiguous" data-candidates="${escapeHtml(matched.candidateDocIds.join(','))}">${escapeHtml(displayLabel)} <em>(多匹配)</em></button>`
      );
    }
    return makePlaceholder(
      `<span class="ed-wikilink ed-wikilink-missing" title="未在库中解析到目标笔记">${escapeHtml(displayLabel)}</span>`
    );
  });

  // 还原代码块
  source = source.replace(new RegExp('DRCODEBLOCK' + nonce + '(\\d+)END', 'g'), (_m, idx) => codeBlocks[Number(idx)] ?? '');

  // 4) 使用安全自定义 Marked 渲染器（禁止原生 HTML 注入、加段落编号用于跨端续读）
  let paragraphIdx = 0;
  const marked = new Marked({ gfm: true, breaks: false });
  marked.use({
    renderer: {
      html({ raw }) {
        // 严禁执行或原样透传任何原始 HTML / script / iframe
        return `<code class="ed-raw-escaped">${escapeHtml(raw)}</code>`;
      },
      paragraph({ tokens }) {
        const inner = this.parser.parseInline(tokens);
        const idx = paragraphIdx++;
        return `<p class="ed-p" data-p-idx="${idx}">${inner}</p>\n`;
      },
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const tag = `h${Math.min(6, Math.max(1, depth))}`;
        const idx = paragraphIdx++;
        return `<${tag} class="ed-h ed-h${depth}" data-p-idx="${idx}">${inner}</${tag}>\n`;
      },
      blockquote({ tokens }) {
        const body = this.parser.parse(tokens);
        const calloutMatch = body.match(/^<p class="ed-p"[^>]*>\s*\[!([a-zA-Z0-9_-]+)\]([+-])?\s*([^\n<]*)(?:<br\s*\/?>|\n)?([\s\S]*)/i);
        if (calloutMatch) {
          const kind = calloutMatch[1].toLowerCase();
          const title = calloutMatch[3]?.trim() || CALLOUT_LABELS[kind] || kind.toUpperCase();
          const rest = calloutMatch[4] || '';
          const cleanedRest = rest.startsWith('</p>') ? rest.slice(4) : `<p class="ed-p">${rest}`;
          return `<aside class="ed-callout ed-callout-${escapeHtml(kind)}"><div class="ed-callout-title">${escapeHtml(title)}</div><div class="ed-callout-body">${cleanedRest}</div></aside>\n`;
        }
        return `<blockquote class="ed-quote">${body}</blockquote>\n`;
      },
      table(token) {
        const header = token.header
          .map((cell) => `<th>${this.parser.parseInline(cell.tokens)}</th>`)
          .join('');
        const rows = token.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${this.parser.parseInline(cell.tokens)}</td>`).join('')}</tr>`)
          .join('');
        return `<div class="ed-table-wrap"><table class="ed-table"><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
      },
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        if (!href || !isSafeExternalHref(href)) {
          return `<span class="ed-blocked-link">${label}</span>`;
        }
        const media = extractMediaKind(href);
        const cls = media ? `ed-ext-link ed-media-pill ed-media-${media}` : 'ed-ext-link';
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<a href="${escapeHtml(href)}" class="${cls}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`;
      },
      image({ href, text }) {
        if (!href || !href.startsWith('https://')) {
          return `<span class="ed-img-fallback">[图片：${escapeHtml(text || '外部图像')}]</span>`;
        }
        return `<figure class="ed-figure"><img src="${escapeHtml(href)}" alt="${escapeHtml(text || '')}" loading="lazy" referrerpolicy="no-referrer" />${text ? `<figcaption>${escapeHtml(text)}</figcaption>` : ''}</figure>`;
      },
    },
  });

  let html = await marked.parse(source);
  for (const [key, val] of placeholders.entries()) {
    html = html.split(key).join(val);
  }

  // 5) 最终 DOMPurify 白名单净化（保留 KaTeX SVG/MathML 安全子集与 button data 属性，彻底阻断 XSS）
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'style', 'base', 'meta', 'link'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'style'],
    ADD_TAGS: ['button', 'aside', 'figure', 'figcaption', 'math', 'semantics', 'mrow', 'mi', 'mn', 'mo', 'mfrac', 'msup', 'msub', 'msqrt', 'mtext', 'annotation'],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ['data-doc-id', 'data-heading', 'data-candidates', 'data-p-idx', 'referrerpolicy', 'target', 'rel', 'type', 'aria-hidden'],
  });
}

export interface SelectionSnapshot {
  docId: string;
  contentRev: string;
  selectedText: string;
  contextBefore: string;
  contextAfter: string;
  relativeRatio: number;
}

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'TR', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'ASIDE', 'HR', 'BR', 'FIGURE', 'FIGCAPTION',
]);

function shouldSkipTextNode(node: Text): boolean {
  const el = node.parentElement;
  if (!el) return true;
  return Boolean(el.closest('.katex-mathml, script, style, noscript'));
}

function closestBlock(node: Node, root: HTMLElement): Element | null {
  let cur: Node | null = node.parentNode;
  while (cur && cur !== root) {
    if (cur.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((cur as Element).tagName)) {
      return cur as Element;
    }
    cur = cur.parentNode;
  }
  return root;
}

/**
 * 去掉仅存在于 DOM `[[Target#Heading]]` 渲染态中的 ` · Heading` 后缀，使其与 canonicalText 对齐
 */
function canonicalVisibleTextForNode(node: Text): string {
  const raw = node.nodeValue || '';
  const btn = node.parentElement?.closest('button.ed-wikilink[data-heading]') as HTMLElement | null;
  if (btn && btn.dataset.heading && btn.firstChild === node && btn.lastChild === node) {
    const suffix = ` · ${btn.dataset.heading}`;
    if (raw.endsWith(suffix) && raw.length > suffix.length) {
      return raw.slice(0, raw.length - suffix.length);
    }
  }
  return raw;
}

/**
 * 在浏览器选区仍有效时，立刻抓取包含两端边界与前后文的选区快照（规避点击按钮时 mousedown 失焦清空选区）
 */
export function captureSelectionSnapshot(
  proseEl: HTMLElement,
  docId: string,
  contentRev: string
): SelectionSnapshot | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!proseEl.contains(range.startContainer) || !proseEl.contains(range.endContainer)) {
    return null;
  }

  const walker = document.createTreeWalker(proseEl, NodeFilter.SHOW_TEXT);
  const beforeParts: string[] = [];
  const selectedParts: string[] = [];
  const afterParts: string[] = [];
  let prevBlock: Element | null = null;
  let totalLen = 0;
  let selStartPos = -1;

  const pushPart = (bucket: string[], text: string, block: Element | null) => {
    if (!text) return;
    if (prevBlock && block !== prevBlock && bucket.length > 0) {
      bucket.push(' ');
    }
    bucket.push(text);
  };

  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    if (shouldSkipTextNode(node)) continue;
    const raw = node.nodeValue || '';
    if (!raw) continue;
    const block = closestBlock(node, proseEl);
    const canonicalNodeText = canonicalVisibleTextForNode(node);

    const isStart = node === range.startContainer;
    const isEnd = node === range.endContainer;
    if (isStart && isEnd) {
      const s = Math.max(0, Math.min(range.startOffset, raw.length));
      const e = Math.max(s, Math.min(range.endOffset, raw.length));
      const sCan = Math.min(s, canonicalNodeText.length);
      const eCan = Math.min(e, canonicalNodeText.length);
      pushPart(beforeParts, canonicalNodeText.slice(0, sCan), block);
      if (selStartPos === -1) selStartPos = totalLen + sCan;
      pushPart(selectedParts, canonicalNodeText.slice(sCan, eCan), block);
      pushPart(afterParts, canonicalNodeText.slice(eCan), block);
    } else if (isStart) {
      const s = Math.max(0, Math.min(range.startOffset, canonicalNodeText.length));
      pushPart(beforeParts, canonicalNodeText.slice(0, s), block);
      if (selStartPos === -1) selStartPos = totalLen + s;
      pushPart(selectedParts, canonicalNodeText.slice(s), block);
    } else if (isEnd) {
      const e = Math.max(0, Math.min(range.endOffset, canonicalNodeText.length));
      if (selStartPos === -1) selStartPos = totalLen;
      pushPart(selectedParts, canonicalNodeText.slice(0, e), block);
      pushPart(afterParts, canonicalNodeText.slice(e), block);
    } else {
      let cmp = 0;
      try {
        cmp = range.comparePoint(node, 0);
      } catch {
        continue;
      }
      if (cmp < 0) {
        pushPart(beforeParts, canonicalNodeText, block);
      } else if (cmp === 0) {
        if (selStartPos === -1) selStartPos = totalLen;
        pushPart(selectedParts, canonicalNodeText, block);
      } else {
        pushPart(afterParts, canonicalNodeText, block);
      }
    }
    totalLen += canonicalNodeText.length;
    prevBlock = block;
  }

  const rawSelected = (selectedParts.join('') || sel.toString()).replace(/\s+/g, ' ').trim();
  if (rawSelected.length < 1 || rawSelected.length > 980) return null;

  const beforeJoined = beforeParts.join('').replace(/\s+/g, ' ').trim();
  const afterJoined = afterParts.join('').replace(/\s+/g, ' ').trim();

  return {
    docId,
    contentRev,
    selectedText: rawSelected,
    contextBefore: beforeJoined.slice(-64),
    contextAfter: afterJoined.slice(0, 64),
    relativeRatio: totalLen > 0 && selStartPos >= 0 ? selStartPos / totalLen : 0,
  };
}

/**
 * 在经过 DOMPurify 净化的安全正文 DOM 上，按多 Text 节点逐段包裹 <mark class="ed-user-hl">：
 * - 完整支持跨 <strong>/<em>/<code>/<a>/<button>/<p>/<li>/<td> 高亮；
 * - 利用 prefix/suffix 与相对位置精确定位重复短语；
 * - 清晰处理重叠批注（记录 data-ann-id 主归属与 data-ann-ids 完整列表），保留原有链接与排版节点；
 * - 返回成功锚定到 DOM 的批注 ID 集合。
 */
export function applyHighlightsToProse(
  root: HTMLElement,
  annotations: AnnotationRecord[],
  canonicalLength = 0
): Set<string> {
  // 1) 干净还原旧的 <mark.ed-user-hl>
  root.querySelectorAll('mark.ed-user-hl').forEach((m) => {
    const parent = m.parentNode;
    if (!parent) return;
    while (m.firstChild) {
      parent.insertBefore(m.firstChild, m);
    }
    parent.removeChild(m);
    parent.normalize();
  });

  const anchoredIds = new Set<string>();
  const activeHighlights = annotations
    .filter((a): a is Extract<AnnotationRecord, { kind: 'highlight' }> => !a.deletedAt && a.kind === 'highlight' && Boolean(a.anchor?.exact))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  if (activeHighlights.length === 0) return anchoredIds;

  // 2) 建立扁平紧凑 DOM 字符索引，每个非空白/非管线字符精确回指到 (Text, offset)
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let compactDom = '';
  const charNodeIdx: number[] = [];
  const charOffsets: number[] = [];

  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    if (shouldSkipTextNode(node)) continue;
    const visible = canonicalVisibleTextForNode(node);
    if (!visible) continue;
    const nodeIdx = textNodes.length;
    textNodes.push(node);
    for (let i = 0; i < visible.length; i++) {
      const ch = visible[i];
      if (/\s/.test(ch) || ch === '|') continue;
      compactDom += ch;
      charNodeIdx.push(nodeIdx);
      charOffsets.push(i);
    }
  }

  if (!compactDom) return anchoredIds;

  // 3) 先在不修改 DOM 的状态下为每条批注计算所有命中的 Text 节点切片
  type NodeSpan = { start: number; end: number; ann: Extract<AnnotationRecord, { kind: 'highlight' }> };
  const spansByNode = new Map<number, NodeSpan[]>();

  for (const ann of activeHighlights) {
    const query = compactContext(ann.anchor.exact);
    if (query.length < 1) continue;

    const hits: number[] = [];
    let from = 0;
    while (from <= compactDom.length - query.length) {
      const idx = compactDom.indexOf(query, from);
      if (idx < 0) break;
      hits.push(idx);
      from = idx + 1;
    }
    if (hits.length === 0) continue;

    let bestHit = hits[0];
    if (hits.length > 1) {
      const wantPrefix = compactContext(ann.anchor.prefix);
      const wantSuffix = compactContext(ann.anchor.suffix);
      const targetRatio = canonicalLength > 0 ? ann.anchor.startUtf16 / canonicalLength : -1;
      let bestScore = -1;
      let bestDist = Infinity;
      for (const h of hits) {
        const pScore = wantPrefix ? commonSuffixLen(compactDom.slice(Math.max(0, h - 96), h), wantPrefix) : 0;
        const sScore = wantSuffix
          ? commonPrefixLen(compactDom.slice(h + query.length, h + query.length + 96), wantSuffix)
          : 0;
        const score = pScore + sScore;
        const dist = targetRatio >= 0 ? Math.abs(h / compactDom.length - targetRatio) : 0;
        if (score > bestScore || (score === bestScore && dist < bestDist)) {
          bestScore = score;
          bestDist = dist;
          bestHit = h;
        }
      }
    }

    const hitStart = bestHit;
    const hitEnd = bestHit + query.length - 1;
    anchoredIds.add(ann.id);

    // 按 Text 节点聚合连续区间（跨多个字符与中间空白一并包入，保证视觉连贯）
    const firstNodeIdx = charNodeIdx[hitStart];
    const lastNodeIdx = charNodeIdx[hitEnd];
    for (let ni = firstNodeIdx; ni <= lastNodeIdx; ni++) {
      const textNode = textNodes[ni];
      const rawVal = textNode.nodeValue || '';
      const rawLen = rawVal.length;
      if (rawLen === 0) continue;
      const parentTag = textNode.parentElement?.tagName;
      if (parentTag && /^(TABLE|THEAD|TBODY|TFOOT|TR|UL|OL|DL)$/.test(parentTag) && !rawVal.trim()) {
        continue;
      }
      let s = 0;
      let e = rawLen;
      if (ni === firstNodeIdx) s = charOffsets[hitStart];
      if (ni === lastNodeIdx) e = Math.min(rawLen, charOffsets[hitEnd] + 1);
      if (e > s) {
        const list = spansByNode.get(ni) ?? [];
        list.push({ start: s, end: e, ann });
        spansByNode.set(ni, list);
      }
    }
  }

  // 4) 对每个受影响的 Text 节点做精确区间切分，安全替换为纯文本 + <mark> 片段（完全支持重叠高亮）
  for (const [nodeIdx, spans] of spansByNode.entries()) {
    const textNode = textNodes[nodeIdx];
    const parent = textNode.parentNode;
    if (!parent) continue;
    const val = textNode.nodeValue || '';
    const points = new Set<number>([0, val.length]);
    for (const sp of spans) {
      points.add(Math.max(0, Math.min(val.length, sp.start)));
      points.add(Math.max(0, Math.min(val.length, sp.end)));
    }
    const sortedPoints = [...points].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();

    for (let i = 0; i < sortedPoints.length - 1; i++) {
      const segStart = sortedPoints[i];
      const segEnd = sortedPoints[i + 1];
      if (segEnd <= segStart) continue;
      const chunk = val.slice(segStart, segEnd);
      const covering = spans.filter((sp) => sp.start <= segStart && sp.end >= segEnd).map((sp) => sp.ann);
      if (covering.length === 0) {
        frag.appendChild(document.createTextNode(chunk));
      } else {
        // 重叠批注按创建时间升序排列，最新一条作为主归属，完整列表存于 data-ann-ids
        const primary = covering[covering.length - 1];
        const mark = document.createElement('mark');
        mark.className = covering.length > 1 ? 'ed-user-hl ed-user-hl-overlap' : 'ed-user-hl';
        mark.dataset.annId = primary.id;
        mark.dataset.annIds = covering.map((a) => a.id).join(',');
        mark.title =
          covering.length > 1
            ? `${covering.length} 条批注（点击查看）：${primary.noteText}`
            : `批注（点击查看/编辑/删除）：${primary.noteText}`;
        mark.appendChild(document.createTextNode(chunk));
        frag.appendChild(mark);
      }
    }
    parent.replaceChild(frag, textNode);
  }

  return anchoredIds;
}
