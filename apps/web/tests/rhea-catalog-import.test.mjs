import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filenameReference } from '../src/rhea/library/forum-names.mjs';
import { forumCatalogSnapshot } from '../src/rhea/library/live-catalog.mjs';
import { catalogWorks, matchCatalogCandidate } from '../src/rhea/library/catalog-import.mjs';

const title = 'Kusuriya no Hitorigoto';
const corrected = '[WF] Kusuriya no Hitorigoto - 19 [BD Ma10p 1080p x265 OPUS AAC][DUAL] [5D95912C]';
const reference = filenameReference('## ' + title + '\n\n' + corrected);
const filename = 'WF_Kusuriya_no_Hitorigoto_19_BD_Ma10p_1080p_x265_OPUS_AAC_DUAL_5D95912C.mkv';
const series = { id: 54492, provider: 'mal', titles: [title, 'The Apothecary Diaries'], format: 'TV', episodes: 24 };
const encodedPost = { id: 41, kind: 'document', filename, caption: '' };

test('joins the corrected Markdown name and the MAL entry to the existing Telegram post', () => {
  const { groups } = catalogWorks([encodedPost], reference);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].posts[0].episode, 19);
  assert.equal(groups[0].posts[0].referenceName, corrected + '.mkv');
  const confirmed = matchCatalogCandidate(groups[0], [series]);
  const forum = forumCatalogSnapshot({ title: 'Letter K [NEW]', channelId: '125', topicId: 31, posts: [encodedPost],
    complete: true, reference, metadata: new Map([[groups[0].key, confirmed]]) });
  assert.equal(forum.messages[0].link, 'https://t.me/c/125/31/41');
  assert.equal(forum.messages[0].filename, filename);
  assert.equal(forum.messages[0].referenceName, corrected + '.mkv');
  assert.deepEqual(forum.series[0].aliases, [{ title: 'The Apothecary Diaries' }]);
  assert.equal(forum.series[0].metadata[0].candidate.id, 54492);
});

test('requires release evidence alongside the CRC and rejects a different episode or an ambiguous title', () => {
  assert.equal(reference.match('Other_19_5D95912C.mkv').reason, 'tag');
  assert.equal(reference.match('WF_Kusuriya_no_Hitorigoto_18_5D95912C.mkv').reason, 'tag');
  assert.equal(reference.match('WF_Kusuriya_no_Hitorigoto_19_5D95912C.mkv').reason, 'exact');
  const { groups: [group] } = catalogWorks([encodedPost], reference);
  assert.equal(matchCatalogCandidate(group, [{ ...series, episodes: 12 }]), undefined);
  assert.equal(matchCatalogCandidate(group, [series, { ...series, id: 1 }]), undefined);
  assert.equal(matchCatalogCandidate({ ...group, season: 2 }, [series]), undefined);
  const second = { ...series, id: 2, titles: [title + ' 2nd Season'] };
  assert.equal(matchCatalogCandidate({ ...group, season: 2 }, [series, second]), second);
  assert.equal(matchCatalogCandidate({ ...group, title: second.titles[0], season: 2 }, [series, second]), second);
});

test('imports an identified cover even if no episode was recognized', () => {
  const { groups } = catalogWorks([{ id: 45, kind: 'cover', heading: 'Kokoro Connect: Michi Random [1.86GB]' }]);
  assert.equal(groups[0].title, 'Kokoro Connect: Michi Random');
  assert.equal(groups[0].posts.length, 0);
});
