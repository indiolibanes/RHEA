import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mirrorIssue } from '../src/rhea/library/mirror-contract.mjs';
import { organizationInput, rebuildIntakeLimit, rebuildIntakeScan, rebuildJournalLimit, rebuildLimit, rebuildRequestLimit } from '../src/rhea/library/organization-contract.mjs';

const plan = { currentTopicId: 8, sourceTopicId: 1, replacementTopicId: 9, beforeId: null, letter: 'K', ids: [31, 32] };

test('derives every reconstruction bound from one set of constants', () => {
  assert.ok(rebuildLimit >= 243, 'the K case must fit in a single plan');
  assert.ok(rebuildIntakeLimit <= rebuildIntakeScan && rebuildIntakeScan % 60 === 0);
  assert.ok(rebuildJournalLimit >= rebuildLimit * 2 * 136 * 2);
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
