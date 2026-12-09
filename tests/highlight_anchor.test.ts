import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCanonicalText, validateClientOpEnvelope } from '@daily-reader/contract';
import { buildAnchorFromSelection } from '../apps/web/src/lib/anchor.ts';

const FAKE_REV = 'a'.repeat(64);
const FAKE_ID = '01M98TCJ7JGCCK4CW0E4WD34JN';

function assertServerValidAnchor(anchor: {
  contentRev: string;
  exact: string;
  prefix: string;
  suffix: string;
  startUtf16: number;
  endUtf16: number;
}) {
  const checked = validateClientOpEnvelope({
    opId: FAKE_ID,
    payload: {
      type: 'annotation.upsert',
      id: FAKE_ID,
      docId: FAKE_ID,
      kind: 'highlight',
      anchor,
      noteText: '测试批注',
      baseRev: 0,
    },
  });
  assert.equal(checked.ok, true, checked.ok ? '' : checked.message);
  assert.equal(anchor.endUtf16 - anchor.startUtf16, anchor.exact.length);
  assert.ok(anchor.prefix.length <= 256);
  assert.ok(anchor.suffix.length <= 256);
}

test('Highlight anchor: repeated phrase disambiguates accurately via surrounding context', () => {
  const md = [
    '第一段讲角色剪影与设定页的核心规范。',
    '',
    '第二段专门拆解作品集评审里的设定页结构与下游交接。',
  ].join('\n');
  const canonical = buildCanonicalText(md);

  const first = buildAnchorFromSelection(canonical, FAKE_REV, '设定页', '角色剪影与', '的核心规范');
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.anchor.exact, '设定页');
    assert.ok(first.anchor.prefix.includes('角色剪影'));
    assertServerValidAnchor(first.anchor);
  }

  const second = buildAnchorFromSelection(canonical, FAKE_REV, '设定页', '作品集评审里的', '结构与下游');
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.anchor.exact, '设定页');
    assert.ok(second.anchor.prefix.includes('作品集评审'));
    assert.ok(second.anchor.startUtf16 > (first.ok ? first.anchor.startUtf16 : 0));
    assertServerValidAnchor(second.anchor);
  }
});

test('Highlight anchor: genuinely ambiguous selection returns ambiguous without silent downgrade', () => {
  const canonical = buildCanonicalText('完全相同的句子重复一次。\n\n完全相同的句子重复一次。');
  const res = buildAnchorFromSelection(canonical, FAKE_REV, '完全相同的句子重复一次。', '', '');
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, 'ambiguous');
    assert.equal(res.matchCount, 2);
  }
});

test('Highlight anchor: cross-bold, cross-list, cross-table, wikilink, and ordered-list selections anchor accurately', () => {
  const syntheticNote = [
    '# 构图与视觉层次综合示例',
    '',
    '这一周我们聚焦视觉语言：**一级剪影识别**、**中级体块节奏**、**三级材质焦点的克制分配**，最后收束到完整设定页。',
    '',
    '需要补充的决定：',
    '- 一级剪影从哪几条比例线长出来（结构来源 / 谱系）；',
    '- 材质明暗为什么把高对比留给脸部与主道具（焦点与层级）；',
    '- 一张给下游制作团队的清晰正侧背三视图。',
    '',
    '| 编号 | 主题 | 核心方法 | 对应位置 |',
    '| --- | --- | --- | --- |',
    '| L1 | 剪影识别 | 缩略图 3 秒辨识 | 第 1 格：外轮廓校验 |',
    '| L2 | 材质节奏 | 粗糙与光滑交替 | 第 2 格：质感分区 |',
    '',
    '延伸资料参考：古典建筑比例与现代平面网格的跨媒介对照。→ [[视觉比例参考卡片|比例参考]]《构图手册》。',
    '',
    '执行清单：',
    '1. 正 / 侧 / 背三视图（简笔即可）',
    '2. 材质色块，标注"明暗分布与反光区间"',
    '3. 主体道具与使用痕迹说明',
    '4. 三种光线条件对比：冷光 / 暖光 / 逆光（← 焦点收束）',
  ].join('\n');

  const canonical = buildCanonicalText(syntheticNote);

  const boldSel = buildAnchorFromSelection(
    canonical,
    FAKE_REV,
    '一级剪影识别、中级体块节奏、三级材质焦点的克制分配',
    '聚焦视觉语言：',
    '，最后收束'
  );
  assert.equal(boldSel.ok, true);
  if (boldSel.ok) assertServerValidAnchor(boldSel.anchor);

  const listSel = buildAnchorFromSelection(
    canonical,
    FAKE_REV,
    '一级剪影从哪几条比例线长出来（结构来源 / 谱系）； 材质明暗为什么把高对比留给脸部与主道具（焦点与层级）；',
    '补充的决定：',
    '一张给下游'
  );
  assert.equal(listSel.ok, true);
  if (listSel.ok) {
    assert.ok(listSel.anchor.exact.includes('一级剪影'));
    assert.ok(listSel.anchor.exact.includes('材质明暗'));
    assertServerValidAnchor(listSel.anchor);
  }

  const tableSel = buildAnchorFromSelection(
    canonical,
    FAKE_REV,
    'L1 剪影识别 缩略图 3 秒辨识 第 1 格：外轮廓校验',
    '对应位置',
    'L2'
  );
  assert.equal(tableSel.ok, true);
  if (tableSel.ok) {
    assert.ok(tableSel.anchor.exact.includes('剪影识别'));
    assertServerValidAnchor(tableSel.anchor);
  }

  const wikiSel = buildAnchorFromSelection(
    canonical,
    FAKE_REV,
    '古典建筑比例与现代平面网格的跨媒介对照。→ 比例参考《构图手册》。',
    '延伸资料参考：',
    '执行清单'
  );
  assert.equal(wikiSel.ok, true);
  if (wikiSel.ok) assertServerValidAnchor(wikiSel.anchor);

  const orderedSel = buildAnchorFromSelection(
    canonical,
    FAKE_REV,
    '背三视图（简笔即可） 材质色块，标注"明暗分布与反光区间" 主体道具与使用痕迹说明 三种光线条件对比：冷光 / 暖光 / 逆光',
    '正 / 侧 / ',
    '（← 焦点收束）'
  );
  assert.equal(orderedSel.ok, true);
  if (orderedSel.ok) {
    assert.ok(orderedSel.anchor.exact.includes('背三视图'));
    assert.ok(orderedSel.anchor.exact.includes('冷光 / 暖光 / 逆光'));
    assertServerValidAnchor(orderedSel.anchor);
  }
});
