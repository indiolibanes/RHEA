import assert from 'node:assert/strict';
import test from 'node:test';
import { recognizeUnorderedTopic } from '../src/rhea/library/unordered-recognition.mjs';
import { planLetterRebuild } from '../src/rhea/library/letter-rebuild.mjs';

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
