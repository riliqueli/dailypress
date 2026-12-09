/**
 * 三方唯一共用字节级可逆托管区块内核（v1.0-draft.2）
 * 共用于：W1 Obsidian 插件、Cloudflare Worker 剥离器、Claude 消费端确定性反馈过滤器。
 *
 * 硬不变量：
 * 1. 只认可两种字面 start 哨兵：`<!-- daily-reader:v1:start -->`（eof=1）与 `<!-- daily-reader:v1:start eof=0 -->`（eof=0），
 *    以及 `<!-- daily-reader:v1:end -->`。
 * 2. 任意插入/更新/删除必须满足：托管区块之外前后缀逐字节相等；首次插入的桥接长度（1 或 2 个 E）严格可逆；
 *    末条合法托管行删除时连同托管区块与桥接一起无损移除，返回原文件字节。
 * 3. 发现裸 CR、重复/损坏哨兵、尾随人工内容、未闭合代码围栏、非法 ULID 或手改托管行，一律返回 conflict/blocked，绝不猜测写盘。
 */

import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START_LF,
  MANAGED_BLOCK_START_NO_EOF_NL,
  ULID_REGEX,
} from './index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export type BlockEol = 'LF' | 'CRLF';

export interface ManagedLineEntry {
  id: string;
  lineIndex: number; // 在块内部行序号
  byteStart: number;
  byteEnd: number; // 含该行终止符
  eol: BlockEol;
  rawLineNoEol: string;
  rawLineWithEol: Uint8Array;
}

export interface InspectedManagedBlock {
  status: 'none' | 'valid' | 'corrupt';
  reason?: string;
  eol?: BlockEol;
  eofFlag?: 0 | 1;
  bridgeStartByte?: number; // 含桥接在内的剥离起点（剥离后 body = bytes.slice(0, bridgeStartByte)）
  blockStartByte?: number;  // start 哨兵起点
  blockEndByte?: number;    // end 哨兵及终止符终点（合法块必等于 bytes.length）
  lines: ManagedLineEntry[];
  manualLines: Array<{ byteStart: number; byteEnd: number; text: string }>;
}

export interface FormatManagedLineInput {
  id: string;          // 26-char Crockford Base32 ULID
  timestampBjt: string; // 'YYYY-MM-DD HH:mm'
  quote?: string | null;
  noteText: string;
}

export type ManagedPatchOp =
  | {
      type: 'insert';
      id: string;
      desiredLineText: string; // 不含 EOL
      requireGeminiLf?: boolean;
    }
  | {
      type: 'update';
      id: string;
      expectedLineContentHash: string; // 无 EOL 行内容 SHA-256 hex lowercase
      desiredLineText: string;         // 不含 EOL
      requireGeminiLf?: boolean;
    }
  | {
      type: 'delete';
      id: string;
      expectedLineContentHash: string | null; // null asserts the target was already absent
      requireGeminiLf?: boolean;
    };

export type ManagedPatchResult =
  | {
      ok: true;
      nextBytes: Uint8Array;
      blockEol: BlockEol | null; // 末条删除后块消失时为 null
      eofFlag: 0 | 1 | null;
      appliedLineBytes: Uint8Array | null; // delete 时为 null
      appliedLineNoEol: string | null;
      noop?: boolean; // 幂等回收：目标状态已达成
    }
  | {
      ok: false;
      outcome: 'conflict' | 'blocked';
      errorCode: string;
      detail: string;
      conflictLocalLine?: string | null;
      conflictLocalLineBytes?: Uint8Array | null;
    };

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const buf = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  const arr = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 确定性字面 Markdown 序列化：保证用户任意文本无法突破单物理行、哨兵结构、冲突标记或 Markdown 活跃语法。
 */
export function serializeLiteralText(raw: string): string {
  // 1) 所有换行压缩为 ' / '，剔除 C0 控制字符（含 NUL、裸 CR）与 U+2028/U+2029 行分隔符
  let s = raw
    .replace(/\r\n|\r|\n|\u2028|\u2029/g, ' / ')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // 2) 转义 HTML / 注释 / 冲突标记 / Markdown 链接图片反引号与块 ID 触发串
  s = s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\^dr-/g, '\\^dr-')
    .replace(/={7,}/g, (m) => m.split('').join('\\'))
    .replace(/(^|\s)---+(?=\s|$)/g, '$1\\---');

  return s.trim();
}

export function formatManagedLine(input: FormatManagedLineInput): string {
  if (!ULID_REGEX.test(input.id)) {
    throw new Error(`Invalid Crockford ULID: ${input.id}`);
  }
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(input.timestampBjt)) {
    throw new Error(`Invalid BJT timestamp format: ${input.timestampBjt}`);
  }
  const safeNote = serializeLiteralText(input.noteText);
  if (!safeNote) {
    throw new Error('noteText must not be empty after sanitization');
  }
  const lead =
    input.quote && input.quote.trim().length > 0
      ? `「${serializeLiteralText(input.quote)}」`
      : '（整篇）';
  return `- ${input.timestampBjt}｜${lead}→ ${safeNote} ^dr-${input.id}`;
}

interface RawLineToken {
  byteStart: number;
  byteEnd: number; // 含 EOL
  textNoEol: string;
  eol: BlockEol | 'CR' | 'NONE';
}

function scanUtf8Lines(bytes: Uint8Array): { ok: true; lines: RawLineToken[]; hasBom: boolean } | { ok: false; reason: string } {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    decoder.decode(bytes);
  } catch {
    return { ok: false, reason: 'INVALID_UTF8' };
  }

  const lines: RawLineToken[] = [];
  let start = 0;
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0x0d) {
      // CR
      if (i + 1 < bytes.length && bytes[i + 1] === 0x0a) {
        const textNoEol = decoder.decode(bytes.subarray(start, i));
        lines.push({ byteStart: start, byteEnd: i + 2, textNoEol, eol: 'CRLF' });
        i += 2;
        start = i;
      } else {
        return { ok: false, reason: 'BARE_CR_DETECTED' };
      }
    } else if (b === 0x0a) {
      const textNoEol = decoder.decode(bytes.subarray(start, i));
      lines.push({ byteStart: start, byteEnd: i + 1, textNoEol, eol: 'LF' });
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < bytes.length) {
    const textNoEol = decoder.decode(bytes.subarray(start, bytes.length));
    lines.push({ byteStart: start, byteEnd: bytes.length, textNoEol, eol: 'NONE' });
  }
  return { ok: true, lines, hasBom };
}

const managedId = /(?:^|[ \t])\^dr-([0-9A-HJKMNP-TV-Z]{26})[ \t]*$/;

export function managedLineMarkerId(line: string): string | null {
  return managedId.exec(line)?.[1] ?? null;
}

/** Terminal ownership markers outside the validated block are evidence, never patch targets. */
export function findOrphanManagedLines(bytes: Uint8Array, inspected: InspectedManagedBlock) {
  const scanned = scanUtf8Lines(bytes.subarray(0, inspected.blockStartByte ?? bytes.length));
  return scanned.ok ? scanned.lines.flatMap(line => {
    const id = managedLineMarkerId(line.textNoEol);
    return id ? [{ id, text: line.textNoEol, bytes: bytes.subarray(line.byteStart, line.byteEnd) }] : [];
  }) : [];
}

function hasUnclosedFenceOrComment(lines: RawLineToken[]): boolean {
  let inFence: string | null = null;
  let inHtmlComment = false;
  for (const line of lines) {
    const t = line.textNoEol;
    if (!inHtmlComment) {
      const fenceMatch = t.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1][0];
        if (!inFence) inFence = marker;
        else if (inFence === marker) inFence = null;
        continue;
      }
    }
    if (!inFence) {
      let idx = 0;
      while (idx < t.length) {
        if (!inHtmlComment) {
          const open = t.indexOf('<!--', idx);
          if (open === -1) break;
          inHtmlComment = true;
          idx = open + 4;
        } else {
          const close = t.indexOf('-->', idx);
          if (close === -1) break;
          inHtmlComment = false;
          idx = close + 3;
        }
      }
    }
  }
  return inFence !== null || inHtmlComment;
}

function isStartSentinel(text: string): { match: true; eofFlag: 0 | 1 } | { match: false } {
  if (text === MANAGED_BLOCK_START_LF) return { match: true, eofFlag: 1 };
  if (text === MANAGED_BLOCK_START_NO_EOF_NL) return { match: true, eofFlag: 0 };
  return { match: false };
}

export function inspectManagedBlock(bytes: Uint8Array): InspectedManagedBlock {
  const scanned = scanUtf8Lines(bytes);
  if (!scanned.ok) {
    return { status: 'corrupt', reason: scanned.reason, lines: [], manualLines: [] };
  }
  const { lines } = scanned;

  const startIdxs: Array<{ idx: number; eofFlag: 0 | 1 }> = [];
  const endIdxs: number[] = [];
  let suspiciousSentinel = false;

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].textNoEol;
    const st = isStartSentinel(t);
    if (st.match) {
      startIdxs.push({ idx: i, eofFlag: st.eofFlag });
    } else if (t === MANAGED_BLOCK_END) {
      endIdxs.push(i);
    } else if (t.includes('<!-- daily-reader:')) {
      suspiciousSentinel = true;
    }
  }

  if (suspiciousSentinel) {
    return { status: 'corrupt', reason: 'UNKNOWN_OR_MALFORMED_SENTINEL', lines: [], manualLines: [] };
  }

  if (startIdxs.length === 0 && endIdxs.length === 0) {
    if (hasUnclosedFenceOrComment(lines)) {
      return { status: 'corrupt', reason: 'UNCLOSED_FENCE_OR_HTML_COMMENT', lines: [], manualLines: [] };
    }
    return { status: 'none', lines: [], manualLines: [] };
  }

  if (startIdxs.length !== 1 || endIdxs.length !== 1) {
    return { status: 'corrupt', reason: 'DUPLICATE_OR_UNPAIRED_SENTINELS', lines: [], manualLines: [] };
  }

  const startInfo = startIdxs[0];
  const endIdx = endIdxs[0];
  if (endIdx <= startInfo.idx) {
    return { status: 'corrupt', reason: 'SENTINEL_ORDER_INVALID', lines: [], manualLines: [] };
  }
  if (endIdx !== lines.length - 1) {
    return { status: 'corrupt', reason: 'TRAILING_CONTENT_AFTER_BLOCK', lines: [], manualLines: [] };
  }

  const startLine = lines[startInfo.idx];
  const endLine = lines[endIdx];
  if (startLine.eol !== 'LF' && startLine.eol !== 'CRLF') {
    return { status: 'corrupt', reason: 'START_LINE_MISSING_EOL', lines: [], manualLines: [] };
  }
  const blockEol: BlockEol = startLine.eol;
  if (endLine.eol !== blockEol) {
    return { status: 'corrupt', reason: 'END_LINE_EOL_MISMATCH', lines: [], manualLines: [] };
  }

  // 校验精确桥接字节：eof=1 需前 1 个 E（一个空行，由上一段的 E + 该空行 E 构成），eof=0 需前 2 个 E（第 1 个为无尾换行的原最后一行补上的 E，或空文件本身前缀为 2 个 E）
  const eolBytes = blockEol === 'CRLF' ? new Uint8Array([0x0d, 0x0a]) : new Uint8Array([0x0a]);
  const eLen = eolBytes.length;
  const blockStartByte = startLine.byteStart;
  let bridgeStartByte: number;

  if (startInfo.eofFlag === 1) {
    // 原文件有尾换行 -> 在原文件字节后追加了 1 个 E，因此 blockStartByte 前至少有 1 个空行 E，且其前面也必须以换行结尾
    if (blockStartByte < eLen) {
      return { status: 'corrupt', reason: 'BRIDGE_MISSING_EOF1', lines: [], manualLines: [] };
    }
    const prevBridge = bytes.subarray(blockStartByte - eLen, blockStartByte);
    if (!bytesEqual(prevBridge, eolBytes)) {
      return { status: 'corrupt', reason: 'BRIDGE_EOL_MISMATCH_EOF1', lines: [], manualLines: [] };
    }
    bridgeStartByte = blockStartByte - eLen;
    if (bridgeStartByte === 0) {
      return { status: 'corrupt', reason: 'EOF1_ON_EMPTY_PREFIX', lines: [], manualLines: [] };
    }
    // 确认剥离后的原文件末尾确实以换行结尾（LF 或 CRLF）
    if (bytes[bridgeStartByte - 1] !== 0x0a) {
      return { status: 'corrupt', reason: 'PREFIX_NOT_ENDING_WITH_NL_FOR_EOF1', lines: [], manualLines: [] };
    }
  } else {
    // eof=0：原文件无尾换行（或为空文件），追加了 2 个 E
    if (blockStartByte < eLen * 2) {
      return { status: 'corrupt', reason: 'BRIDGE_MISSING_EOF0', lines: [], manualLines: [] };
    }
    const b1 = bytes.subarray(blockStartByte - eLen * 2, blockStartByte - eLen);
    const b2 = bytes.subarray(blockStartByte - eLen, blockStartByte);
    if (!bytesEqual(b1, eolBytes) || !bytesEqual(b2, eolBytes)) {
      return { status: 'corrupt', reason: 'BRIDGE_EOL_MISMATCH_EOF0', lines: [], manualLines: [] };
    }
    bridgeStartByte = blockStartByte - eLen * 2;
    // 剥离后的原文件若非空，绝不可已经以换行结尾
    if (bridgeStartByte > 0 && bytes[bridgeStartByte - 1] === 0x0a) {
      return { status: 'corrupt', reason: 'PREFIX_ALREADY_ENDED_WITH_NL_FOR_EOF0', lines: [], manualLines: [] };
    }
  }

  // 检查前缀（托管区外正文）是否存在未闭合围栏或注释
  const prefixLines = lines.slice(0, startInfo.idx);
  if (hasUnclosedFenceOrComment(prefixLines)) {
    return { status: 'corrupt', reason: 'UNCLOSED_FENCE_OR_HTML_COMMENT_BEFORE_BLOCK', lines: [], manualLines: [] };
  }

  // 解析块内行
  const managedLines: ManagedLineEntry[] = [];
  const manualLines: Array<{ byteStart: number; byteEnd: number; text: string }> = [];
  const seenIds = new Set<string>();

  for (let i = startInfo.idx + 1; i < endIdx; i++) {
    const l = lines[i];
    if (l.eol !== blockEol) {
      return { status: 'corrupt', reason: 'BLOCK_INTERNAL_EOL_MISMATCH', lines: [], manualLines: [] };
    }
    const idMatch = l.textNoEol.match(/ \^dr-([0-9A-HJKMNP-TV-Z]{26})$/);
    if (idMatch) {
      const id = idMatch[1];
      if (seenIds.has(id)) {
        return { status: 'corrupt', reason: `DUPLICATE_MANAGED_ID:${id}`, lines: [], manualLines: [] };
      }
      seenIds.add(id);
      managedLines.push({
        id,
        lineIndex: i - startInfo.idx - 1,
        byteStart: l.byteStart,
        byteEnd: l.byteEnd,
        eol: blockEol,
        rawLineNoEol: l.textNoEol,
        rawLineWithEol: bytes.slice(l.byteStart, l.byteEnd),
      });
    } else {
      // 用户在区块内手写或改坏了 ^dr- 后缀的行 -> 标记为 manualLines，写入绝不删除它
      manualLines.push({
        byteStart: l.byteStart,
        byteEnd: l.byteEnd,
        text: l.textNoEol,
      });
    }
  }

  return {
    status: 'valid',
    eol: blockEol,
    eofFlag: startInfo.eofFlag,
    bridgeStartByte,
    blockStartByte,
    blockEndByte: bytes.length,
    lines: managedLines,
    manualLines,
  };
}

/**
 * 确定性字节剥离：
 * - status === 'none' -> 原样返回 bytes
 * - status === 'valid' -> 仅当块内无人工手写行时完整剥离；若含人工手写行则返回 stripped 失败（由调用方决定隔离或显式保留）
 * - status === 'corrupt' -> 失败，绝不猜测剥离
 */
export function stripManagedBlockBytes(
  bytes: Uint8Array,
  options?: { allowManualLinesInBlock?: boolean }
):
  | { ok: true; strippedBytes: Uint8Array; inspected: InspectedManagedBlock }
  | { ok: false; reason: string; inspected: InspectedManagedBlock } {
  const inspected = inspectManagedBlock(bytes);
  if (inspected.status === 'corrupt') {
    return { ok: false, reason: inspected.reason || 'CORRUPT_BLOCK', inspected };
  }
  if (inspected.status === 'none') {
    return { ok: true, strippedBytes: bytes, inspected };
  }
  if (inspected.manualLines.length > 0 && !options?.allowManualLinesInBlock) {
    return { ok: false, reason: 'MANUAL_LINES_INSIDE_MANAGED_BLOCK', inspected };
  }
  return {
    ok: true,
    strippedBytes: bytes.slice(0, inspected.bridgeStartByte!),
    inspected,
  };
}

function detectInitialBlockEol(bytes: Uint8Array, requireGeminiLf?: boolean): { ok: true; eol: BlockEol } | { ok: false; reason: string } {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const text = decoder.decode(bytes.subarray(hasBom ? 3 : 0));
  const hasCrlf = text.includes('\r\n');
  const hasBareLf = text.replace(/\r\n/g, '').includes('\n');

  if (requireGeminiLf) {
    if (hasBom) return { ok: false, reason: 'GEMINI_FILE_HAS_BOM' };
    if (hasCrlf) return { ok: false, reason: 'GEMINI_FILE_NOT_PURE_LF' };
    return { ok: true, eol: 'LF' };
  }
  // 纯 CRLF 用 CRLF，其余（LF / Mixed / 无换行）统一用 LF
  if (hasCrlf && !hasBareLf) return { ok: true, eol: 'CRLF' };
  return { ok: true, eol: 'LF' };
}

/**
 * 字节级可逆单行补丁引擎（insert / update / delete）
 */
export async function applyManagedPatch(
  origBytes: Uint8Array,
  op: ManagedPatchOp
): Promise<ManagedPatchResult> {
  if (!ULID_REGEX.test(op.id)) {
    return { ok: false, outcome: 'blocked', errorCode: 'INVALID_ULID', detail: `Invalid id: ${op.id}` };
  }

  const inspected = inspectManagedBlock(origBytes);
  if (op.type === 'delete') {
    const orphan = findOrphanManagedLines(origBytes, inspected).find(line => line.id === op.id);
    if (orphan) {
      return {
        ok: false,
        outcome: 'conflict',
        errorCode: 'MANAGED_LINE_OUTSIDE_BLOCK',
        detail: `^dr-${op.id} exists outside the validated managed block`,
        conflictLocalLine: orphan.text,
        conflictLocalLineBytes: orphan.bytes,
      };
    }
  }
  if (inspected.status === 'corrupt') {
    return {
      ok: false,
      outcome: 'blocked',
      errorCode: 'WRITEBACK_BLOCK_CORRUPT',
      detail: inspected.reason || 'Corrupt managed block',
    };
  }

  if (op.type === 'insert') {
    if (/[\r\n]/.test(op.desiredLineText)) {
      return { ok: false, outcome: 'blocked', errorCode: 'INVALID_MANAGED_LINE', detail: 'Line contains EOL' };
    }
    if (!op.desiredLineText.endsWith(` ^dr-${op.id}`)) {
      return { ok: false, outcome: 'blocked', errorCode: 'INVALID_MANAGED_LINE', detail: 'Line missing matching ^dr-id' };
    }

    if (inspected.status === 'none') {
      const eolCheck = detectInitialBlockEol(origBytes, op.requireGeminiLf);
      if (!eolCheck.ok) {
        return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_EOL_POLICY_BLOCKED', detail: eolCheck.reason };
      }
      const blockEol = eolCheck.eol;
      const eStr = blockEol === 'CRLF' ? '\r\n' : '\n';
      const hasTrailingNl = origBytes.length > 0 && origBytes[origBytes.length - 1] === 0x0a;
      const eofFlag: 0 | 1 = hasTrailingNl ? 1 : 0;
      const startSentinel = eofFlag === 1 ? MANAGED_BLOCK_START_LF : MANAGED_BLOCK_START_NO_EOF_NL;
      const bridge = eofFlag === 1 ? eStr : eStr + eStr;
      const lineWithEolBytes = encoder.encode(op.desiredLineText + eStr);
      const appendix = encoder.encode(`${bridge}${startSentinel}${eStr}${op.desiredLineText}${eStr}${MANAGED_BLOCK_END}${eStr}`);
      const nextBytes = concatBytes(origBytes, appendix);

      // 写前逐字节自检：前缀相等 + 剥离可逆
      if (!bytesEqual(nextBytes.subarray(0, origBytes.length), origBytes)) {
        return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_BYTE_ASSERT_FAILED', detail: 'Prefix mismatch' };
      }
      const roundtrip = stripManagedBlockBytes(nextBytes);
      if (!roundtrip.ok || !bytesEqual(roundtrip.strippedBytes, origBytes)) {
        return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_BYTE_ASSERT_FAILED', detail: 'Strip roundtrip mismatch' };
      }

      return {
        ok: true,
        nextBytes,
        blockEol,
        eofFlag,
        appliedLineBytes: lineWithEolBytes,
        appliedLineNoEol: op.desiredLineText,
      };
    }

    // 已有合法块
    const existing = inspected.lines.find((l) => l.id === op.id);
    if (existing) {
      if (existing.rawLineNoEol === op.desiredLineText) {
        return {
          ok: true,
          nextBytes: origBytes,
          blockEol: inspected.eol!,
          eofFlag: inspected.eofFlag!,
          appliedLineBytes: existing.rawLineWithEol,
          appliedLineNoEol: existing.rawLineNoEol,
          noop: true,
        };
      }
      return {
        ok: false,
        outcome: 'conflict',
        errorCode: 'MANAGED_LINE_ALREADY_EXISTS_DIFFERENT',
        detail: `ID ${op.id} already exists with different content`,
        conflictLocalLine: existing.rawLineNoEol,
        conflictLocalLineBytes: existing.rawLineWithEol,
      };
    }

    const blockEol = inspected.eol!;
    const eStr = blockEol === 'CRLF' ? '\r\n' : '\n';
    const endLineBytes = encoder.encode(MANAGED_BLOCK_END + eStr);
    const insertAt = origBytes.length - endLineBytes.length;
    if (!bytesEqual(origBytes.subarray(insertAt), endLineBytes)) {
      return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_BYTE_ASSERT_FAILED', detail: 'End sentinel tail mismatch' };
    }
    const lineWithEolBytes = encoder.encode(op.desiredLineText + eStr);
    const prefix = origBytes.subarray(0, insertAt);
    const suffix = origBytes.subarray(insertAt);
    const nextBytes = concatBytes(prefix, lineWithEolBytes, suffix);

    if (
      !bytesEqual(nextBytes.subarray(0, insertAt), prefix) ||
      !bytesEqual(nextBytes.subarray(insertAt + lineWithEolBytes.length), suffix)
    ) {
      return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_BYTE_ASSERT_FAILED', detail: 'Insert surrounding bytes changed' };
    }

    return {
      ok: true,
      nextBytes,
      blockEol,
      eofFlag: inspected.eofFlag!,
      appliedLineBytes: lineWithEolBytes,
      appliedLineNoEol: op.desiredLineText,
    };
  }

  if (op.type === 'update') {
    if (/[\r\n]/.test(op.desiredLineText) || !op.desiredLineText.endsWith(` ^dr-${op.id}`)) {
      return { ok: false, outcome: 'blocked', errorCode: 'INVALID_MANAGED_LINE', detail: 'Invalid update line' };
    }
    if (inspected.status === 'none') {
      return {
        ok: false,
        outcome: 'conflict',
        errorCode: 'MANAGED_BLOCK_MISSING_ON_UPDATE',
        detail: 'Managed block missing when attempting update',
        conflictLocalLine: null,
      };
    }
    const target = inspected.lines.find((l) => l.id === op.id);
    if (!target) {
      return {
        ok: false,
        outcome: 'conflict',
        errorCode: 'MANAGED_LINE_MISSING_ON_UPDATE',
        detail: `Managed line ^dr-${op.id} not found`,
        conflictLocalLine: null,
      };
    }
    const currentContentHash = await sha256Hex(target.rawLineNoEol);
    const desiredContentHash = await sha256Hex(op.desiredLineText);
    if (currentContentHash === desiredContentHash) {
      return {
        ok: true,
        nextBytes: origBytes,
        blockEol: inspected.eol!,
        eofFlag: inspected.eofFlag!,
        appliedLineBytes: target.rawLineWithEol,
        appliedLineNoEol: target.rawLineNoEol,
        noop: true,
      };
    }
    if (currentContentHash !== op.expectedLineContentHash) {
      return {
        ok: false,
        outcome: 'conflict',
        errorCode: 'MANAGED_LINE_MODIFIED_LOCALLY',
        detail: `Line hash mismatch for ^dr-${op.id}`,
        conflictLocalLine: target.rawLineNoEol,
        conflictLocalLineBytes: target.rawLineWithEol,
      };
    }

    const eStr = target.eol === 'CRLF' ? '\r\n' : '\n';
    const newLineBytes = encoder.encode(op.desiredLineText + eStr);
    const prefix = origBytes.subarray(0, target.byteStart);
    const suffix = origBytes.subarray(target.byteEnd);
    const nextBytes = concatBytes(prefix, newLineBytes, suffix);

    if (
      !bytesEqual(nextBytes.subarray(0, target.byteStart), prefix) ||
      !bytesEqual(nextBytes.subarray(target.byteStart + newLineBytes.length), suffix)
    ) {
      return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_BYTE_ASSERT_FAILED', detail: 'Update surrounding bytes changed' };
    }

    return {
      ok: true,
      nextBytes,
      blockEol: inspected.eol!,
      eofFlag: inspected.eofFlag!,
      appliedLineBytes: newLineBytes,
      appliedLineNoEol: op.desiredLineText,
    };
  }

  // delete
  if (inspected.status === 'none') {
    return {
      ok: true,
      nextBytes: origBytes,
      blockEol: null,
      eofFlag: null,
      appliedLineBytes: null,
      appliedLineNoEol: null,
      noop: true,
    };
  }
  const target = inspected.lines.find((l) => l.id === op.id);
  if (!target) {
    // 仅当区块内不含人工行才算已删除幂等，否则可能被用户手改掉了 ^dr-id，必须报 conflict！
    if (inspected.manualLines.length > 0) {
      return {
        ok: false,
        outcome: 'conflict',
        errorCode: 'MANAGED_LINE_MISSING_WITH_MANUAL_LINES',
        detail: `^dr-${op.id} missing while unrecognized manual lines exist inside block`,
        conflictLocalLine: inspected.manualLines.map((m) => m.text).join('\n'),
      };
    }
    return {
      ok: true,
      nextBytes: origBytes,
      blockEol: inspected.eol!,
      eofFlag: inspected.eofFlag!,
      appliedLineBytes: null,
      appliedLineNoEol: null,
      noop: true,
    };
  }
  const currentContentHash = await sha256Hex(target.rawLineNoEol);
  if (currentContentHash !== op.expectedLineContentHash) {
    return {
      ok: false,
      outcome: 'conflict',
      errorCode: 'MANAGED_LINE_MODIFIED_LOCALLY_ON_DELETE',
      detail: `Line hash mismatch before delete for ^dr-${op.id}`,
      conflictLocalLine: target.rawLineNoEol,
      conflictLocalLineBytes: target.rawLineWithEol,
    };
  }

  // 若这是最后一条托管行且块内无用户手写行：整块连同桥接一起移除，精确还原原文件字节！
  if (inspected.lines.length === 1 && inspected.manualLines.length === 0) {
    const restored = origBytes.slice(0, inspected.bridgeStartByte!);
    return {
      ok: true,
      nextBytes: restored,
      blockEol: null,
      eofFlag: null,
      appliedLineBytes: null,
      appliedLineNoEol: null,
    };
  }

  // 否则仅删除该单行，保留其余托管行和任何块内人工行
  const prefix = origBytes.subarray(0, target.byteStart);
  const suffix = origBytes.subarray(target.byteEnd);
  const nextBytes = concatBytes(prefix, suffix);
  if (
    !bytesEqual(nextBytes.subarray(0, target.byteStart), prefix) ||
    !bytesEqual(nextBytes.subarray(target.byteStart), suffix)
  ) {
    return { ok: false, outcome: 'blocked', errorCode: 'WRITEBACK_BYTE_ASSERT_FAILED', detail: 'Delete surrounding bytes changed' };
  }

  return {
    ok: true,
    nextBytes,
    blockEol: inspected.eol!,
    eofFlag: inspected.eofFlag!,
    appliedLineBytes: null,
    appliedLineNoEol: null,
  };
}
