import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupTopicDocuments } from '../src/rhea/library/anime-enrichment.mjs';
import { canonicalReleaseName, filenameReference } from '../src/rhea/library/forum-names.mjs';

// Synthetic reference in the Markdown layout of "RHEA - Referência de nomes.md".
const reference = filenameReference(`# Animes
## Kusuriya no Hitorigoto
[WF] Kusuriya no Hitorigoto - 19 [BD Ma10p 1080p x265 OPUS AAC][DUAL] [5D95912C]
[WF] Kusuriya no Hitorigoto - 20 [BD Ma10p 1080p x265 OPUS AAC][DUAL] [6A11B0C2]
### 2nd Season
[WF] Kusuriya no Hitorigoto S2 - 03 [WEB 1080p] [0A1B2C3D]
## K-On!
### 2nd Season
[EA-Seitokai]K-On!!_-_27_Final_[1920x1080][BDRIP][h264][B4A48572]
`);
const named = filename => {
  const match = reference.match(filename);
  return [match.reason, canonicalReleaseName(filename, match)];
};

test('the Markdown name replaces every common Telegram spelling of the same file', () => {
  const corrected = '[WF] Kusuriya no Hitorigoto - 19 [BD Ma10p 1080p x265 OPUS AAC][DUAL] [5D95912C].mkv';
  for (const filename of [
    '_WF_ Kusuriya_no_Hitorigoto_-_19 _BD_Ma10p_1080p_x265_OPUS_AAC__DUAL_ _5D95912C_.mkv',
    'WF_Kusuriya_no_Hitorigoto_19_BD_Ma10p_1080p_x265_OPUS_AAC_DUAL_5D95912C.mkv',
    '%5BWF%5D%20Kusuriya%20no%20Hitorigoto%20-%2019%20%5BBD%20Ma10p%201080p%20x265%20OPUS%20AAC%5D%5BDUAL%5D%20%5B5D95912C%5D.mkv',
    '[WF]_Kusuriya_no_Hitorigoto_-_19_[BD_Ma10p_1080p_x265_OPUS_AAC][DUAL]_[5D95912C].mkv',
    'WF Kusuriya no Hitorigoto 19 BD Ma10p 1080p x265 OPUS AAC DUAL.mkv',
  ]) assert.deepEqual(named(filename), ['exact', corrected], filename);
  assert.deepEqual(named('EA-Seitokai_K-On_27_Final_1920x1080_BDRIP_h264_B4A48572.mkv'),
    ['exact', '[EA-Seitokai]K-On!!_-_27_Final_[1920x1080][BDRIP][h264][B4A48572].mkv']);
});

test('a shortened name is accepted only when it points to one file with the same episode', () => {
  assert.deepEqual(named('WF_Kusuriya_no_Hitorigoto_20_BD_Ma10p_1080p.mkv')[0], 'exact');
  assert.equal(reference.match('WF_Kusuriya_no_Hitorigoto_2.mkv').reason, 'unmatched');
  assert.equal(reference.match('WF_Kusuriya_no_Hitorigoto_21_BD_Ma10p_1080p.mkv').reason, 'unmatched');
});

test('works, seasons and display names come from the Markdown, not from the Telegram filename', () => {
  const posts = [
    { id: 1, kind: 'document', filename: 'WF_Kusuriya_no_Hitorigoto_19_BD_Ma10p_1080p_x265_OPUS_AAC_DUAL_5D95912C.mkv' },
    { id: 2, kind: 'document', filename: 'WF_Kusuriya_no_Hitorigoto_S2_03_WEB_1080p_0A1B2C3D.mkv' },
  ];
  const { groups, unassigned } = groupTopicDocuments(posts, reference);
  assert.equal(unassigned, 0);
  assert.deepEqual(groups.map(group => [group.title, group.season, group.referenceSeries, group.posts[0].episode]),
    [['Kusuriya no Hitorigoto', undefined, 'Kusuriya no Hitorigoto', 19], ['Kusuriya no Hitorigoto', 2, 'Kusuriya no Hitorigoto', 3]]);
  assert.match(groups[0].posts[0].referenceName, /^\[WF\] Kusuriya no Hitorigoto - 19 /);
});

test('a group named by InfoAnime is recognised before the title even without brackets or "sub"', async () => {
  const { registerFansubs } = await import('../src/rhea/library/forum-names.mjs');
  registerFansubs(['Boteco', 'Otto Fansub']);
  const { groups } = groupTopicDocuments([
    { id: 1, kind: 'document', filename: 'Boteco_Kaguya-sama_wa_Kokurasetai_Ultra_Romantic_01_1080p.mkv' },
    { id: 2, kind: 'document', filename: 'Otto_Fansub_Koori_Zokusei_Danshi_02_1080p.mkv' },
  ]);
  assert.deepEqual(groups.map(group => group.title).sort(), ['Kaguya-sama wa Kokurasetai Ultra Romantic', 'Koori Zokusei Danshi']);
});

test('an explicit episode placeholder restores the name only when all surrounding tokens match', () => {
  const lookup = filenameReference('## Animes\n### Winter Edition\n- `[Group] Winter Edition [XX] [WEBRip 1080p x264]`\n');
  const filename = '_Group_ Winter_Edition_07__WEBRip_1080p_x264_.mkv';
  const { groups } = groupTopicDocuments([{ id: 1, kind: 'document', filename }], lookup);
  assert.equal(groups[0].posts[0].episode, 7);
  assert.equal(groups[0].posts[0].referenceName, '[Group] Winter Edition [07] [WEBRip 1080p x264].mkv');
  assert.equal(lookup.match(filename.replace('1080p', '720p')).reason, 'unmatched');
  assert.match(lookup.match(filename.replace('x264_', 'x264ABC12345_')).name, /\[07\]/u);
  assert.match(lookup.match(filename.replace('1080p_x264_', '1080p_')).name, /\[07\]/u);
});

test('a complete long title and episode match with clipped technical tags, but conflicts remain unresolved', () => {
  const title = 'Tenkou-saki no Seiso Karen na Bishoujo ga, Mukashi Danshi to Omotte Issho ni Asonda Osananajimi Datta Ken';
  const first = '[CFSB] ' + title + ' - 01 [1080p][WEB-DL][AVC][AAC][EA0B5943]';
  const reference = filenameReference('## Animes\n### ' + title + '\n- `' + first + '`');
  const prefix = 'CFSB_' + title.replace('Tenkou-saki', 'Tenkousaki').replace(/[ ,]+/g, '_') + '_01';
  assert.deepEqual([reference.match(prefix + '_1080pWEB-D.mkv').reason, reference.match(prefix + '.mkv').name], ['exact', first]);
  assert.equal(reference.match(prefix + '_720p.mkv').reason, 'unmatched');
  assert.equal(reference.match(prefix.replace(/01$/, '02') + '_1080p.mkv').reason, 'unmatched');
});
