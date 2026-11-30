import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mirrorIssue } from '../src/rhea/library/mirror-contract.mjs';
import { interruptionReason } from '../src/rhea/library/rebuild-activity.mjs';
import { mtprotoResult } from '../src/rhea/library/mtproto-contract.mjs';
import { forumPageSize } from '../src/rhea/library/forum-contract.mjs';
import { organizationInput, rebuildIntakeLimit, rebuildIntakeScan, rebuildJournalLimit, rebuildLetterPageLimit,
  rebuildLimit, rebuildPublicationLimit, rebuildRequestLimit, rebuildResponseLimit } from '../src/rhea/library/organization-contract.mjs';

const plan = { currentTopicId: 8, sourceTopicId: 1, replacementTopicId: 9, beforeId: null, letter: 'K', ids: [31, 32] };

test('derives every reconstruction bound from one set of constants', () => {
  assert.equal(rebuildLimit, 1800);
  assert.ok(rebuildLetterPageLimit * forumPageSize > rebuildLimit);
  assert.ok(rebuildIntakeScan > rebuildLimit && rebuildIntakeLimit <= rebuildIntakeScan && rebuildIntakeScan % forumPageSize === 0);
  assert.ok(rebuildJournalLimit >= rebuildLimit * 2 * 136 * 2);
});

test('the relay and queue can carry a full reconstruction with large Unicode captions', async () => {
  const order = Array.from({ length: rebuildLimit }, (_, i) => 10_000 + i);
  const publications = order.flatMap(id => [{ id, kind: 'name', text: '音'.repeat(512) },
    { id, kind: 'insert', text: 'A [1 GiB]\n' + '音'.repeat(1014), bold: 1,
      url: 'https://cdn.myanimelist.net/images/anime/' + 'a'.repeat(450) + '.jpg' }]);
  const selection = { ...plan, ids: order, order, backupTopicId: 18, publications };
  const body = { ...selection, approval: 'a'.repeat(43), confirm: true };
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= rebuildRequestLimit);
  assert.ok(organizationInput('rebuildapprove', body));
  const response = mtprotoResult('rebuild_queue', { selection }, 'rebuildqueue');
  assert.equal(response.status, 200);
  const reply = await response.text();
  assert.ok(Buffer.byteLength(reply) <= rebuildResponseLimit);
  assert.equal(JSON.parse(reply).selection.publications.length, rebuildPublicationLimit);
});

test('accepts an optional backup topic and keeps the previous shape valid', () => {
  assert.deepEqual(organizationInput('rebuildpreview', plan), plan);
  assert.deepEqual(organizationInput('rebuildpreview', { ...plan, backupTopicId: 18 }), { ...plan, backupTopicId: 18 });
  const approval = { ...plan, backupTopicId: 18, approval: 'a'.repeat(43), confirm: true };
  assert.deepEqual(organizationInput('rebuildapprove', approval), approval);
  assert.equal(organizationInput('rebuildpreview', { ...plan, backupTopicId: 1 }), null);
  assert.equal(organizationInput('rebuildpreview', { ...plan, backupTopicId: 'x' }), null);
  assert.equal(organizationInput('rebuildpreview', { ...plan, backupTopicId: 18, extra: true }), null);
});

test('exposes the backup configuration and scan budget issues without leaking detail', () => {
  assert.deepEqual(mirrorIssue({ side: 'destination', code: 'backup_unconfigured' }), { side: 'destination', code: 'backup_unconfigured' });
  assert.equal(mirrorIssue({ side: 'source', code: 'backup_unconfigured' }), undefined);
  assert.deepEqual(mirrorIssue({ side: 'source', code: 'history_limit', detail: 'scan_budget' }), { side: 'source', code: 'history_limit', detail: 'scan_budget' });
  assert.deepEqual(mirrorIssue({ side: 'source', code: 'history_limit', detail: 'other' }), { side: 'source', code: 'history_limit' });
  const cover = { side: 'source', code: 'cover_order', postId: 592, detail: 'reply', movedPostId: 590, relatedPostId: 591, sourceTopicId: 12 };
  assert.deepEqual(mirrorIssue({ ...cover, caption: 'Private fixture', filename: 'fixture.mkv' }), cover);
  assert.deepEqual(mirrorIssue({ ...cover, detail: 'other' }), { side: 'source', code: 'cover_order', postId: 592 });
  assert.deepEqual(mirrorIssue({ ...cover, movedPostId: -1 }), { side: 'source', code: 'cover_order', postId: 592 });
});

test('exposes only approved source conflict details and Telegram message IDs', () => {
  const issue = { side: 'source', code: 'album_or_reply', detail: 'partial_album', postId: 2070, relatedPostId: 2069, sourceTopicId: 1 };
  assert.deepEqual(mirrorIssue({ ...issue, caption: 'Fixture' }), issue);
  assert.deepEqual(mirrorIssue({ ...issue, relatedPostId: '2069', sourceTopicId: -1 }),
    { side: 'source', code: 'album_or_reply', detail: 'partial_album', postId: 2070 });
});

test('keeps the caption issue and post number without exposing the original caption', () => {
  for (const detail of ['text_length', 'text_bounds', 'text_mention', 'text_entity']) {
    const issue = { side: 'source', code: 'unsupported_post', postId: 1772, detail };
    assert.deepEqual(mirrorIssue({ ...issue, caption: 'Private fixture' }), issue);
  }
});

test('accepts a bounded full order and rejects duplicates, missing intake IDs and mixed insertion modes', () => {
  const order = Array.from({ length: rebuildLimit }, (_, i) => 2_147_483_647 - i);
  const body = { ...plan, ids: [...order], order, backupTopicId: 18,
    approval: 'a'.repeat(43), confirm: true };
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= rebuildRequestLimit);
  assert.deepEqual(organizationInput('rebuildapprove', body), body);
  for (const value of [
    { ...plan, order: [31, 32, 32] }, { ...plan, order: [31] },
    { ...plan, order: [31, 32], beforeId: 20 },
    { ...plan, order: [31, 32], insertions: [{ beforeId: 20, ids: [31] }, { beforeId: null, ids: [32] }] },
  ]) assert.equal(organizationInput('rebuildpreview', value), null);
  assert.deepEqual(organizationInput('rebuildpreview', { ...plan, ids: [], order: [20] })?.order, [20]);
  const selected = { ...plan, order: [20, 31, 32], coverIds: [20], blockIds: [20, 32], excludeIds: [21] };
  assert.deepEqual(organizationInput('rebuildpreview', selected), selected);
  assert.equal(organizationInput('rebuildpreview', { ...selected, excludeIds: [32] }), null);
  assert.equal(organizationInput('rebuildpreview', { ...selected, blockIds: [21] }), null);
});

test('names the differing part of a copied post with categories, positions and counts only', () => {
  const issue = { side: 'local', code: 'destination_changed', detail: 'different_post', postId: 13436,
    fields: ['attachment', 'text', 'format', 'bogus'], textAt: 12, textDelta: -1, textFrom: 'letter', textTo: 'end',
    formatExtra: 2, formatMissing: 0, formatKinds: ['Url', 'Hashtag', 'Secret'], text: 'caption', filename: 'file.mkv' };
  const safe = mirrorIssue(issue);
  assert.deepEqual(safe, { side: 'local', code: 'destination_changed', detail: 'different_post', postId: 13436,
    fields: ['text', 'format', 'attachment'], textAt: 12, textDelta: -1, textFrom: 'letter', textTo: 'end',
    formatExtra: 2, formatMissing: 0, formatKinds: ['Url', 'Hashtag'] });
  assert.equal(interruptionReason(safe, true),
    'Uma publicação no [NEW] difere do que a RHEA registrou (publicação #13436). Diverge em: texto (posição 12), formatação (Url, Hashtag), anexo.');
  // Out-of-range or malformed positions are dropped instead of trusted, and an older reader still renders.
  assert.deepEqual(mirrorIssue({ ...issue, fields: ['text'], textAt: -1, formatKinds: 'Url' }),
    { side: 'local', code: 'destination_changed', detail: 'different_post', postId: 13436, fields: ['text'] });
  const legacy = mirrorIssue({ side: 'destination', code: 'destination_changed', detail: 'different_post', postId: 9 });
  assert.deepEqual(legacy, { side: 'destination', code: 'destination_changed', detail: 'different_post', postId: 9 });
  assert.equal(interruptionReason(legacy, true), 'Uma publicação no backup difere do que a RHEA registrou (publicação #9).');
  const layout = mirrorIssue({ side: 'local', code: 'destination_changed', detail: 'different_layout', postId: 5, fields: ['album', 'reply'] });
  assert.equal(interruptionReason(layout, true), 'Os álbuns ou as respostas no [NEW] divergem do registro (publicação #5). Diverge em: resposta, álbum.');
  // Unrelated details never carry the fields.
  assert.deepEqual(mirrorIssue({ side: 'local', code: 'destination_changed', detail: 'different_ids', fields: ['text'], missingCount: 1 }),
    { side: 'local', code: 'destination_changed', detail: 'different_ids', missingCount: 1 });
});
