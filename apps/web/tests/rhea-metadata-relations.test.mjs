import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importRelations, relatedWorks } from '../src/rhea/library/metadata-relations.mjs';

test('loads each MAL entry once and displays relations only for works in the plan', async () => {
  const imported = new Map([['first', { id: 1, provider: 'mal', titles: ['First'] }],
    ['copy', { id: 1, provider: 'mal', titles: ['First'] }], ['second', { id: 2, provider: 'mal', titles: ['Second'] }]]);
  const seen = [];
  const result = await importRelations(imported, { sleep: async () => {}, lookup: async id => {
    seen.push(id);
    return { state: 'candidates', candidates: [{ id, relations: id === 1 ? [
      { id: 2, type: 'side_story' }, { id: 3, type: 'sequel' },
    ] : [] }] };
  } });
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(relatedWorks({ key: 'first' }, imported, result.relations), [{ type: 'side_story', title: 'Second' }]);
  assert.equal(result.incomplete, 0);
});

test('a provider pause leaves remaining relations explicitly incomplete', async () => {
  const imported = new Map([['a', { id: 1, provider: 'mal' }], ['b', { id: 2, provider: 'mal' }]]);
  const result = await importRelations(imported, { sleep: async () => {}, lookup: async () => ({ state: 'rate_limited' }) });
  assert.equal(result.incomplete, 2);
});
