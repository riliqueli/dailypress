import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanTextForSpeech,
  detectSpeakLang,
  estimateSegmentBaseSec,
  extractJapaneseForSpeech,
  formatTtsDuration,
  ratioToSegmentIndex,
} from '../apps/web/src/lib/tts.ts';

test('TTS-01: extractJapaneseForSpeech strips romaji and Chinese glosses cleanly', () => {
  assert.equal(extractJapaneseForSpeech('あい（ai｜愛）'), 'あい');
  assert.equal(extractJapaneseForSpeech('部屋（へや）'), 'へや');
  assert.equal(extractJapaneseForSpeech('例：部屋の 中に 誰も いません。（房间里谁也没有）'), '部屋の中に誰もいません。');
  assert.equal(extractJapaneseForSpeech('例: あかい かさ（红色的伞）'), 'あかいかさ');
});

test('TTS-02: detectSpeakLang distinguishes Japanese, English, and Chinese paragraphs', () => {
  assert.equal(detectSpeakLang('今日は時間がありません。'), 'ja-JP');
  assert.equal(detectSpeakLang('Austin Wintory composed the Journey soundtrack with a solo cello.'), 'en-US');
  assert.equal(detectSpeakLang('罗尔斯在《正义论》中对功利主义提出了经典批评。'), 'zh-CN');
});

test('TTS-03: cleanTextForSpeech removes URLs, dr anchors, and wikilink brackets', () => {
  const raw = '参考 [[Day020 伦理]] https://example.com/a?b=1 正文内容 ^dr-01ARZ3NDEKTSV4RRFFQ69G5FAV';
  assert.equal(cleanTextForSpeech(raw), '参考 Day020 伦理 正文内容');
});

test('TTS-04: duration estimation, formatting, and seek ratio mapping work accurately', () => {
  assert.equal(formatTtsDuration(0), '00:00');
  assert.equal(formatTtsDuration(125), '02:05');
  assert.equal(formatTtsDuration(3665), '1:01:05');
  assert.ok(estimateSegmentBaseSec('一二三四五六七八九十', 'zh-CN') > 1.5);
  const segs = [{ baseSec: 10 }, { baseSec: 30 }, { baseSec: 60 }];
  assert.equal(ratioToSegmentIndex(segs, 0), 0);
  assert.equal(ratioToSegmentIndex(segs, 0.05), 0);
  assert.equal(ratioToSegmentIndex(segs, 0.2), 1);
  assert.equal(ratioToSegmentIndex(segs, 0.5), 2);
  assert.equal(ratioToSegmentIndex(segs, 1), 2);
});
