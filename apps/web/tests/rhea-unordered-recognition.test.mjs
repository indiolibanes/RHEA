import assert from 'node:assert/strict';
import test from 'node:test';
import { recognizeTelegramTopic, recognizeUnorderedTopic } from '../src/rhea/library/unordered-recognition.mjs';
import { filenameReference } from '../src/rhea/library/forum-names.mjs';
import { intakeLetterBatches, planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';

const doc = (id, filename, props = {}) => ({ id, filename, kind: 'document', ...props });
const cover = (id, title) => ({ id, kind: 'cover', caption: 'Series: ' + title });

function plan(posts, letter = 'K') {
  const inventory = recognizeUnorderedTopic(posts);
  return { inventory, rebuild: planLetterRebuild({ letter, currentPosts: [], intakePosts: posts,
    intakeWorks: inventory.groups, unorderedIntake: true, complete: true }) };
}

test('interleaved titles join a distant cover and an explicit text header, independently of input order', () => {
  const posts = [cover(80, 'Kestrel'), doc(10, 'Kestrel-S01E03.mkv'),
    { id: 30, kind: 'note', caption: 'Series: Kite | S02E01' },
    doc(90, '02.mkv', { replyToId: 30 }), doc(75, 'Kestrel-S01E01.mkv'),
    doc(85, 'Kite-S02E01.mkv'), doc(81, '03.mkv'), doc(16, 'Acacia-S01E01.mkv')];
  const { rebuild, inventory } = plan(posts);
  assert.deepEqual(rebuild.order, [80, 75, 10, 30, 85, 90]);
  assert.deepEqual(rebuild.order, plan([...posts].reverse()).rebuild.order);
  assert.deepEqual(inventory.unassignedPosts, [{ id: 81, filename: '03.mkv' }]);
  assert.equal(inventory.groups.find(group => group.title === 'Kite').posts.find(post => post.id === 90).evidence, 'reply');
});

test('leaves a conflicted album together and does not infer a title transitively through weak replies', () => {
  const posts = [cover(10, 'Kestrel'), doc(12, '01.mkv', { replyToId: 10 }),
    doc(13, '02.mkv', { replyToId: 12 }),
    doc(20, 'Kestrel-S01E02.mkv', { albumId: '77' }),
    doc(21, 'Kite-S01E02.mkv', { albumId: '77' }),
    doc(22, '03.mkv', { albumId: '77' }),
    doc(29, 'Kite-S01E01.mkv', { replyToId: 10 }),
    doc(35, 'Kestrel-S01E04.mkv', { caption: 'Series: Kite' })];
  const { rebuild, inventory } = plan(posts);
  assert.deepEqual(rebuild.ids, [10, 12]);
  assert.deepEqual(inventory.unassignedPosts.map(post => post.id), [13, 20, 21, 22, 29, 35]);
  assert.deepEqual(inventory.conflicts.map(post => post.id), [20, 21, 22, 29, 35]);
});

test('inherits identity from a single named album member and holds albums containing an unsupported companion', () => {
  const first = [doc(12, 'Kestrel-S01E01.mkv', { albumId: '42' }), doc(13, '02.mkv', { albumId: '42' })];
  assert.deepEqual(plan(first).rebuild.ids, [12, 13]);
  const extra = { id: 14, kind: 'cover', caption: '', albumId: '42' };
  const { rebuild } = plan([...first, extra]);
  assert.deepEqual(rebuild.ids, []);
  assert.deepEqual(rebuild.heldAlbums, [{ ids: [12, 13, 14], blockedBy: 14, reason: 'mixed_identity' }]);
});

test('holds an ambiguous detached cover and replies whose anchor is missing', () => {
  const posts = [cover(55, 'Kestrel'), doc(50, 'Kestrel-S02E02.mkv', { replyToId: 15 }),
    doc(60, 'Kestrel-S01E01.mkv'), doc(40, 'Kestrel-S02E01.mkv')];
  const { rebuild } = plan(posts);
  assert.deepEqual(rebuild.ids, [60, 40]);
  assert.deepEqual(rebuild.heldHeaders.map(post => post.id), [55]);
  assert.deepEqual(rebuild.heldReplies, [{ id: 50, parentId: 15 }]);
});

test('keeps a unique caption and a unique cover together for the same work', () => {
  const posts = [{ ...cover(42, 'Kestrel'), replyToId: 20 },
    doc(10, 'Kestrel-S01E01.mkv'), { id: 20, kind: 'note', caption: 'Series: Kestrel' },
    doc(49, '02.mkv', { replyToId: 42 })];
  const { rebuild } = plan(posts);
  assert.deepEqual(rebuild.order, [20, 42, 10, 49]);
  assert.deepEqual(rebuild.heldHeaders, []);
});

test('leaves incompatible numbering from a caption or linked season for review', () => {
  const posts = [{ id: 9, kind: 'note', caption: 'Series: Kestrel | S01E01' },
    doc(10, 'S02E01.mkv', { replyToId: 9 }),
    doc(11, 'Kestrel-S01E02.mkv', { caption: 'Series: Kestrel | S01E03' }),
    doc(12, 'clip.mkv', { caption: 'Series: Kestrel | S01E04' })];
  const { inventory, rebuild } = plan(posts);
  assert.deepEqual(inventory.conflicts.map(post => post.id), [10, 11]);
  assert.equal(inventory.groups[0].posts[0].episode, 4);
  assert.deepEqual(rebuild.ids, [9, 12]);
});

test('recognizes flattened releases, specials and split archives without treating size notes as titles', () => {
  const reference = filenameReference([
    '## Animes', '### Naming reference',
    '- `[Fixture] Naming Reference - 01 [BD]`',
  ].join('\n'));
  const posts = [
    doc(10, 'Fixture_Kestrel_Go_Specials_01_BD_1080p.mkv', { albumId: '11' }),
    doc(11, 'Fixture_Kestrel_Go_Specials_02_BD_1080p.mkv', { albumId: '11' }),
    doc(12, 'Fixture_Acacia_01_WEB_1080p_HEVC_EAC_3_912CB8ED.mkv'),
    doc(13, 'Fixture_Kestrel_Memory_of_Winter_BD_1080p_FLAC_D0BCA3C6.mkv'),
    doc(14, 'Fixture_Kestrel_River_Story_BD_1080p.part1.rar', { albumId: '12' }),
    doc(15, 'Fixture_Kestrel_River_Story_BD_1080p.part2.rar', { albumId: '12' }),
    { id: 16, kind: 'note', caption: 'Kestrel 6.63GB' },
    doc(17, 'Fixture_5_Sparrows_S00E02_BD_1080p.mkv', { albumId: '13' }),
    doc(18, 'Fixture_5_Sparrows_S00E03_BD_1080p.mkv', { albumId: '13' }),
  ];
  const { groups, unassignedPosts } = recognizeUnorderedTopic(posts.toReversed(), reference);
  assert.deepEqual(unassignedPosts, []);
  assert.equal(groups.find(group => group.title === 'Acacia').posts[0].episode, 1);
  assert.deepEqual(groups.find(group => group.title === 'Kestrel River Story').posts.map(post => post.part), [1, 2]);
  assert.deepEqual(intakeLetterBatches(groups).map(batch => [batch.letter, batch.files]), [['#', 2], ['A', 1], ['K', 5]]);
  const rebuild = planLetterRebuild({ letter: '#', currentPosts: [], intakePosts: posts,
    intakeWorks: groups, unorderedIntake: true, complete: true });
  assert.deepEqual(rebuild.order, [17, 18]);
  assert.deepEqual(rebuild.heldAlbums, []);
});


test('automatically detects interleaved titles and leaves an unlinked numeric file for review', () => {
  const posts = [
    { id: 1, kind: 'cover', heading: 'Kumo' },
    { id: 2, kind: 'document', filename: '[Team] Kumo - 01.mkv' },
    { id: 3, kind: 'document', filename: '[Team] Nami - 01.mkv' },
    { id: 4, kind: 'document', filename: '[Team] Kumo - 02.mkv' },
    { id: 5, kind: 'document', filename: '03.mkv' },
  ];
  const result = recognizeTelegramTopic(posts);
  assert.equal(result.unordered, true);
  assert.deepEqual(result.unassignedPosts.map(post => post.id), [5]);
  assert.deepEqual(result.groups.find(group => group.title === 'Kumo').posts.map(post => post.id), [2, 4]);
});

test('retains a consecutive cover and episode block when there is no mixing evidence', () => {
  const result = recognizeTelegramTopic([
    { id: 1, kind: 'cover', heading: 'Kumo' },
    { id: 2, kind: 'document', filename: '[Team] Kumo - 01.mkv' },
    { id: 3, kind: 'document', filename: '02.mkv' },
    { id: 4, kind: 'cover', heading: 'Nami' },
    { id: 5, kind: 'document', filename: '[Team] Nami - 01.mkv' },
  ]);
  assert.equal(result.unordered, false);
  assert.deepEqual(result.groups.find(group => group.title === 'Kumo').posts.map(post => post.id), [2, 3]);
  assert.equal(result.unassigned, 0);
});
