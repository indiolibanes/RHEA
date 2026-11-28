import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupTopicDocuments } from '../src/rhea/library/anime-enrichment.mjs';
import { planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';

const doc = (id, filename) => ({ id, kind: 'document', filename });
const note = (id, title) => ({ id, kind: 'note', caption: 'Series: ' + title });
const intake = (title, ids) => [{ title, posts: ids.map(id => ({ id, episode: id % 100 })) }];

test('reads underscore releases with a group tag, a Final marker and a CRC tail', () => {
  const posts = [
    doc(1, '#AnimeNSK_Kanata_no_Astra_11_BD_1920x1080_HEVC_10Bit_AAAAAAAA.mkv'),
    doc(2, '#AnimeNSK_Kanata_no_Astra_12_Final_BD_1920x1080_HEVC_10Bit_6C697CD8.mkv'),
    doc(3, 'Tsuki_ga_Kirei_03_1080p.mkv'),
    doc(4, 'random_stuff.zip'),
  ];
  const { groups, unassigned } = groupTopicDocuments(posts);
  const kanata = groups.find(group => group.title === 'Kanata no Astra');
  assert.deepEqual(kanata.posts.map(post => post.episode), [11, 12]);
  assert.equal(groups.find(group => group.title === 'Tsuki ga Kirei').posts[0].episode, 3);
  assert.equal(unassigned, 1);
});

test('groups a film named with its year and no episode number', () => {
  const { groups, unassigned } = groupTopicDocuments([doc(1, 'Kaze no Tani no Nausicaä (1984) [1080p].mkv')]);
  assert.equal(unassigned, 0);
  assert.equal(groups[0].title, 'Kaze no Tani no Nausicaä');
  assert.equal(groups[0].missingEpisode, true);
});

test('reassembles overlapping works and preserves covers and other content', () => {
  const posts = [
    doc(10, '[Fixture] Kumo - 02.mkv'), note(11, 'Kanata'), doc(12, '[Fixture] Kanata - 01.mkv'),
    doc(13, '[Fixture] Kumo - 01.mkv'), doc(14, '[Fixture] Zeta - 01.mkv'),
    { id: 15, kind: 'note', caption: 'Anotação' }, doc(16, '[Fixture] Kanata - 02.mkv'),
  ];
  const plan = planLetterRebuild({ letter: 'K', currentPosts: posts, complete: true,
    intakeWorks: [...intake('Kiri', [302, 301]), ...intake('Azure', [303])] });
  assert.deepEqual(plan.groups.map(group => group.title), ['Kanata', 'Kiri', 'Kumo', 'Zeta']);
  assert.deepEqual(plan.ids, [301, 302]);
  assert.deepEqual(plan.order, [11, 12, 16, 301, 302, 13, 10, 14, 15]);
  assert.deepEqual([plan.checks.outOfLetter, plan.checks.unclassified], [1, 1]);
});

test('reorders without Requests and keeps separate releases for the same title', () => {
  const posts = [doc(10, '[Fixture] K-ON!! - 01.mkv'), doc(11, '[Fixture] Koi - 01.mkv')];
  const args = { letter: 'K', currentPosts: posts };
  const existing = planLetterRebuild({ ...args, complete: true, intakeWorks: [] });
  assert.deepEqual([existing.ids, existing.order], [[], [11, 10]]);
  const combined = planLetterRebuild({ ...args, complete: false, intakeWorks: intake('Koi', [301]) });
  assert.equal(combined.checks.incomplete, true);
  assert.deepEqual(combined.groups.map(group => group.title), ['Koi', 'Koi', 'K-ON!!']);
  assert.deepEqual(combined.order, [11, 301, 10]);
});
