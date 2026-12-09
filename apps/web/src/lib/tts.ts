/**
 * DailyPress 内置段落朗读器与单句发音引擎（基于 Web SpeechSynthesis API，零后端成本）
 * - 支持正文段落提取、长段自动按句切片（避免 Android/Chrome 长句静音截断）
 * - 支持中 / 英 / 日语自动语音识别切换与日语单词卡纯净假名提取
 * - 支持可拖拽朗读进度条（含 onboundary 段内平滑推进、预估已听/总时长与按比例跳转）
 * - 支持 WakeLock 亮屏防熄屏断播与过期 sessionToken 防竞态
 */

export interface SpeakSegment {
  index: number;
  el: HTMLElement | null;
  pIdx: number | null;
  text: string;
  lang: 'zh-CN' | 'ja-JP' | 'en-US';
  /** 以标准 1.0x 语速估算的相对时长权重（秒） */
  baseSec: number;
}

export interface TtsStateSnapshot {
  supported: boolean;
  status: 'idle' | 'playing' | 'paused';
  currentIndex: number;
  total: number;
  rate: number;
  voiceName: string;
  currentText: string;
  lang: 'zh-CN' | 'ja-JP' | 'en-US';
  /** 0..1 总体朗读进度（包含当前段内 onboundary 偏移） */
  progress: number;
  /** 按当前倍速估算的已读秒数 */
  elapsedSec: number;
  /** 按当前倍速估算的全文总秒数 */
  totalSec: number;
  error: string | null;
}

const RATE_STORAGE_KEY = 'dp_tts_rate';

export function isTtsSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

export function loadSavedTtsRate(): number {
  try {
    const raw = Number(localStorage.getItem(RATE_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 0.7 && raw <= 2.2) return raw;
  } catch {
    // ignore
  }
  return 1.15;
}

export function saveTtsRate(rate: number): void {
  try {
    localStorage.setItem(RATE_STORAGE_KEY, String(rate));
  } catch {
    // ignore
  }
}

export function detectSpeakLang(text: string, hint?: 'zh-CN' | 'ja-JP' | 'en-US'): 'zh-CN' | 'ja-JP' | 'en-US' {
  const kanaCount = (text.match(/[\u3040-\u30ff]/g) || []).length;
  if (kanaCount >= 2 || (hint === 'ja-JP' && kanaCount >= 1)) return 'ja-JP';
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinCount = (text.match(/[A-Za-z]/g) || []).length;
  if (latinCount > 12 && latinCount > cjkCount * 2.5) return 'en-US';
  return hint || 'zh-CN';
}

/**
 * 按 1.0x 语速估算单段朗读秒数（中文/日语约 4.4 字/秒，英文约 14.5 字符/秒）
 */
export function estimateSegmentBaseSec(text: string, lang: 'zh-CN' | 'ja-JP' | 'en-US'): number {
  const len = Math.max(1, text.trim().length);
  const charsPerSec = lang === 'en-US' ? 14.5 : 4.4;
  return Math.max(0.8, len / charsPerSec);
}

export function formatTtsDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function ratioToSegmentIndex(segments: readonly Pick<SpeakSegment, 'baseSec'>[], ratio: number): number {
  if (!segments.length) return 0;
  const clamped = Math.max(0, Math.min(1, ratio));
  if (clamped >= 0.999) return segments.length - 1;
  const total = segments.reduce((acc, s) => acc + s.baseSec, 0);
  if (total <= 0) return Math.min(segments.length - 1, Math.floor(clamped * segments.length));
  const target = clamped * total;
  let acc = 0;
  for (let i = 0; i < segments.length; i++) {
    acc += segments[i].baseSec;
    if (target < acc) return i;
  }
  return segments.length - 1;
}

/**
 * 专用于《学习日报》日语单词卡的纯净日语发音提取：
 * - `あい（ai｜愛）` -> `あい`
 * - `部屋（へや）` -> `へや`（优先用假名避免误读）
 * - `例：部屋の 中に 誰も いません。（房间里没人）` -> `部屋の中に誰もいません。`
 */
export function extractJapaneseForSpeech(raw: string): string {
  let s = raw.replace(/^例[：:]\s*/, '').trim();
  const parenMatch = s.match(/^([^（(]+)[（(]([^）)]+)[）)]$/);
  if (parenMatch) {
    const head = parenMatch[1].trim();
    const inner = parenMatch[2].trim();
    if (/^[\u3040-\u30ffー・\s]+$/.test(inner)) {
      return inner.replace(/\s+/g, '');
    }
    if (/[\u3040-\u30ff]/.test(head)) {
      return head.replace(/\s+/g, '');
    }
  }
  s = s.replace(/[（(][^）)]*[\u4e00-\u9fff][^）)]*[）)]/g, '');
  s = s.replace(/[（(][A-Za-z0-9\s|｜\-]+[）)]/g, '');
  return s.replace(/\s+/g, '').trim() || raw.trim();
}

export function cleanTextForSpeech(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\^dr-[0-9A-HJKMNP-TV-Z]{26}/gi, '')
    .replace(/[#*`~_]{2,}/g, ' ')
    .replace(/\[\[|\]\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitLongText(text: string, maxLen = 220): string[] {
  if (text.length <= maxLen) return [text];
  const sentences = text.split(/(?<=[。！？；.!?\n])/u).map(s => s.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = '';
  for (const s of sentences) {
    if (buf.length + s.length <= maxLen) {
      buf += (buf ? ' ' : '') + s;
    } else {
      if (buf) chunks.push(buf);
      if (s.length <= maxLen) {
        buf = s;
      } else {
        for (let i = 0; i < s.length; i += maxLen) {
          chunks.push(s.slice(i, i + maxLen));
        }
        buf = '';
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks.length ? chunks : [text];
}

function visibleTextOfElement(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.katex-mathml, pre, script, style, noscript').forEach(node => node.remove());
  return cleanTextForSpeech(clone.textContent || '');
}

/**
 * 从渲染后的 .ed-prose 容器抽取有序段落列表（每段绑定 DOM 引用，支持实时高亮与点击跳播）
 */
export function extractSpeakableSegments(
  proseEl: HTMLElement,
  docHint?: 'zh-CN' | 'ja-JP' | 'en-US'
): SpeakSegment[] {
  const candidates = Array.from(
    proseEl.querySelectorAll<HTMLElement>('[data-p-idx], h1, h2, h3, h4, li, blockquote')
  );
  const picked: HTMLElement[] = [];
  for (const el of candidates) {
    if (el.closest('pre, table, .katex, .ed-math-block')) continue;
    const hasInnerBlock = Array.from(el.querySelectorAll('[data-p-idx], p, li')).some(
      child => child !== el && candidates.includes(child as HTMLElement)
    );
    if (hasInnerBlock) continue;
    if (picked.some(prev => prev.contains(el))) continue;
    picked.push(el);
  }

  const segments: SpeakSegment[] = [];
  for (const el of picked) {
    const text = visibleTextOfElement(el);
    if (text.length < 2) continue;
    const pIdxAttr = el.getAttribute('data-p-idx') || el.closest('[data-p-idx]')?.getAttribute('data-p-idx');
    const pIdx = pIdxAttr != null && /^\d+$/.test(pIdxAttr) ? Number(pIdxAttr) : null;
    const lang = detectSpeakLang(text, docHint);
    for (const part of splitLongText(text, 220)) {
      segments.push({
        index: segments.length,
        el,
        pIdx,
        text: part,
        lang,
        baseSec: estimateSegmentBaseSec(part, lang),
      });
    }
  }
  return segments;
}

export function pickBestVoice(
  voices: SpeechSynthesisVoice[],
  lang: 'zh-CN' | 'ja-JP' | 'en-US'
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  const prefix = lang.slice(0, 2).toLowerCase();
  const exact = voices.filter(v => v.lang.toLowerCase() === lang.toLowerCase());
  const family = exact.length ? exact : voices.filter(v => v.lang.toLowerCase().startsWith(prefix));
  if (!family.length) return null;

  const score = (v: SpeechSynthesisVoice) => {
    const n = v.name.toLowerCase();
    let s = 0;
    if (n.includes('natural') || n.includes('neural')) s += 40;
    if (n.includes('xiaoxiao') || n.includes('yunxi') || n.includes('nanami') || n.includes('aria')) s += 30;
    if (n.includes('google') || n.includes('microsoft')) s += 15;
    if (n.includes('samsung')) s += 10;
    if (v.localService) s += 5;
    if (v.default) s += 3;
    return s;
  };
  return [...family].sort((a, b) => score(b) - score(a))[0] ?? null;
}

/**
 * 轻量的单句朗读（适用于日语闪卡单词与例句发音）
 */
export function speakOneShot(text: string, lang: 'zh-CN' | 'ja-JP' | 'en-US' = 'ja-JP', rate = 0.95): boolean {
  if (!isTtsSupported()) return false;
  const cleaned = lang === 'ja-JP' ? extractJapaneseForSpeech(text) : cleanTextForSpeech(text);
  if (!cleaned) return false;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(cleaned);
    utter.lang = lang;
    utter.rate = rate;
    const voice = pickBestVoice(window.speechSynthesis.getVoices(), lang);
    if (voice) utter.voice = voice;
    window.speechSynthesis.speak(utter);
    return true;
  } catch {
    return false;
  }
}

type WakeLockSentinelLike = { release: () => Promise<void> };

export class EditorialTtsPlayer {
  private segments: SpeakSegment[] = [];
  private prefixBaseSec: number[] = [];
  private totalBaseSec = 0;
  private index = 0;
  private inSegRatio = 0;
  private status: 'idle' | 'playing' | 'paused' = 'idle';
  private rate = loadSavedTtsRate();
  private sessionToken = 0;
  private activeEl: HTMLElement | null = null;
  private wakeLock: WakeLockSentinelLike | null = null;
  private error: string | null = null;
  private lastVoiceName = '';
  private lastBoundaryEmit = 0;
  private listener: ((state: TtsStateSnapshot) => void) | null = null;

  subscribe(fn: (state: TtsStateSnapshot) => void): () => void {
    this.listener = fn;
    this.emit();
    return () => {
      if (this.listener === fn) this.listener = null;
    };
  }

  getState(): TtsStateSnapshot {
    const seg = this.segments[this.index];
    const baseElapsed =
      (this.prefixBaseSec[this.index] ?? 0) + (seg ? seg.baseSec * Math.max(0, Math.min(1, this.inSegRatio)) : 0);
    const totalSec = this.totalBaseSec / this.rate;
    const elapsedSec = baseElapsed / this.rate;
    const progress = this.totalBaseSec > 0 ? Math.max(0, Math.min(1, baseElapsed / this.totalBaseSec)) : 0;
    return {
      supported: isTtsSupported(),
      status: this.status,
      currentIndex: this.index,
      total: this.segments.length,
      rate: this.rate,
      voiceName: this.lastVoiceName,
      currentText: seg?.text ?? '',
      lang: seg?.lang ?? 'zh-CN',
      progress,
      elapsedSec,
      totalSec,
      error: this.error,
    };
  }

  private emit() {
    this.listener?.(this.getState());
  }

  private clearActiveHighlight() {
    if (this.activeEl) {
      this.activeEl.classList.remove('dp-tts-active');
      this.activeEl = null;
    }
  }

  private highlightElement(el: HTMLElement | null) {
    if (this.activeEl === el) return;
    this.clearActiveHighlight();
    if (el) {
      el.classList.add('dp-tts-active');
      this.activeEl = el;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  private async acquireWakeLock() {
    try {
      const nav = navigator as unknown as { wakeLock?: { request: (t: 'screen') => Promise<WakeLockSentinelLike> } };
      if (!this.wakeLock && nav.wakeLock) {
        this.wakeLock = await nav.wakeLock.request('screen');
      }
    } catch {
      // WakeLock unavailable or rejected — non-fatal
    }
  }

  private releaseWakeLock() {
    const wl = this.wakeLock;
    this.wakeLock = null;
    wl?.release().catch(() => undefined);
  }

  loadFromProse(proseEl: HTMLElement, docHint?: 'zh-CN' | 'ja-JP' | 'en-US'): number {
    this.stop();
    this.segments = extractSpeakableSegments(proseEl, docHint);
    this.prefixBaseSec = [];
    let acc = 0;
    for (const s of this.segments) {
      this.prefixBaseSec.push(acc);
      acc += s.baseSec;
    }
    this.totalBaseSec = acc;
    this.index = 0;
    this.inSegRatio = 0;
    this.error = null;
    this.emit();
    return this.segments.length;
  }

  play(startIndex?: number) {
    if (!isTtsSupported()) {
      this.error = '当前浏览器不支持内置语音朗读';
      this.emit();
      return;
    }
    if (!this.segments.length) {
      this.error = '未检测到可朗读正文段落';
      this.emit();
      return;
    }
    if (typeof startIndex === 'number' && startIndex >= 0 && startIndex < this.segments.length) {
      this.index = startIndex;
      this.inSegRatio = 0;
    }
    this.error = null;
    this.status = 'playing';
    void this.acquireWakeLock();
    this.speakCurrent();
  }

  playFromElement(el: HTMLElement): boolean {
    const idx = this.segments.findIndex(s => s.el === el || (s.el && s.el.contains(el)));
    if (idx === -1) return false;
    this.play(idx);
    return true;
  }

  seekToIndex(targetIndex: number) {
    if (!this.segments.length) return;
    const clamped = Math.max(0, Math.min(this.segments.length - 1, Math.floor(targetIndex)));
    this.index = clamped;
    this.inSegRatio = 0;
    if (this.status === 'playing') {
      this.play(clamped);
    } else {
      this.highlightElement(this.segments[clamped]?.el ?? null);
      this.emit();
    }
  }

  seekToRatio(ratio: number) {
    if (!this.segments.length) return;
    const targetIdx = ratioToSegmentIndex(this.segments, ratio);
    this.seekToIndex(targetIdx);
  }

  previewIndexForRatio(ratio: number): number {
    return ratioToSegmentIndex(this.segments, ratio);
  }

  pause() {
    if (this.status !== 'playing') return;
    this.sessionToken++;
    if (isTtsSupported()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    this.status = 'paused';
    this.releaseWakeLock();
    this.emit();
  }

  resume() {
    if (this.status === 'paused' || this.status === 'idle') {
      this.play(this.index);
    }
  }

  togglePlayPause() {
    if (this.status === 'playing') this.pause();
    else this.resume();
  }

  next() {
    if (!this.segments.length) return;
    this.seekToIndex(Math.min(this.segments.length - 1, this.index + 1));
  }

  prev() {
    if (!this.segments.length) return;
    this.seekToIndex(Math.max(0, this.index - 1));
  }

  setRate(rate: number) {
    this.rate = Math.max(0.7, Math.min(2.2, Number(rate.toFixed(2))));
    saveTtsRate(this.rate);
    if (this.status === 'playing') {
      this.play(this.index);
    } else {
      this.emit();
    }
  }

  stop() {
    this.sessionToken++;
    if (isTtsSupported()) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    this.status = 'idle';
    this.inSegRatio = 0;
    this.clearActiveHighlight();
    this.releaseWakeLock();
    this.emit();
  }

  private speakCurrent() {
    const seg = this.segments[this.index];
    if (!seg) {
      this.stop();
      return;
    }
    const token = ++this.sessionToken;
    this.inSegRatio = 0;
    this.lastBoundaryEmit = 0;
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }

    this.highlightElement(seg.el);
    const utter = new SpeechSynthesisUtterance(seg.text);
    utter.lang = seg.lang;
    utter.rate = this.rate;
    const voice = pickBestVoice(window.speechSynthesis.getVoices(), seg.lang);
    if (voice) {
      utter.voice = voice;
      this.lastVoiceName = voice.name;
    }

    utter.onboundary = (ev) => {
      if (token !== this.sessionToken || this.status !== 'playing') return;
      if (typeof ev.charIndex !== 'number' || seg.text.length <= 0) return;
      const now = Date.now();
      if (now - this.lastBoundaryEmit < 160) return;
      this.lastBoundaryEmit = now;
      this.inSegRatio = Math.max(0, Math.min(0.98, ev.charIndex / seg.text.length));
      this.emit();
    };

    utter.onend = () => {
      if (token !== this.sessionToken || this.status !== 'playing') return;
      if (this.index + 1 < this.segments.length) {
        this.index++;
        this.inSegRatio = 0;
        this.speakCurrent();
      } else {
        this.index = 0;
        this.inSegRatio = 0;
        this.stop();
      }
    };

    utter.onerror = (ev) => {
      if (token !== this.sessionToken || this.status !== 'playing') return;
      const errCode = (ev as SpeechSynthesisErrorEvent).error;
      if (errCode === 'canceled' || errCode === 'interrupted') return;
      this.error = `朗读中断（${errCode || '语音引擎不可用'}）`;
      this.status = 'paused';
      this.releaseWakeLock();
      this.emit();
    };

    this.emit();
    window.speechSynthesis.speak(utter);
  }
}
