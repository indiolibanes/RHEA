import assert from 'node:assert/strict';
import test from 'node:test';
import { scanIllustrationDuplicates, trashIllustrationDuplicates } from '../src/rhea/gdrive/illustration-duplicates.mjs';
import { fingerprintEdge } from '../src/rhea/image-fingerprint.mjs';

const folder = (id, name, parent) => ({ id, name, parent, mimeType: 'application/vnd.google-apps.folder' });
const image = (id, parent, fields = {}) => ({
  id, name: id + '.jpg', parent, image: true, preview: true, mimeType: 'image/jpeg',
  size: 80_000, width: 1000, height: 1000, can: { trash: true }, version: '1', ...fields,
});
const callbacks = { signal: new AbortController().signal, onStep() {}, cached: async () => new Map() };
const shaft = folder('shaft', 'Shaft');
const danbooru = folder('danbooru', 'Danbooru', 'illusts');
const md5 = 'abcde12345'.repeat(3) + '12';

function patternedImage(shift = 0) {
  const pixels = new Uint8Array(fingerprintEdge ** 2 * 4);
  for (let cell = 0; cell < pixels.length / 4; cell++) {
    const color = ((cell % fingerprintEdge) % 9 > 4 ? 64 : 180) + shift;
    pixels.set([color, color, color, 255], cell * 4);
  }
  return { pixels, ratio: 1 };
}

test('walks both roots and compares exact copies and re-encoded illustrations without writing', async () => {
  const lists = {
    shaft: [[folder('pixiv', 'Artist (123)', shaft.id)], [image('shaft-exact', shaft.id, { md5 })]],
    pixiv: [[image('shaft-visual', 'pixiv'), image('other-composition', 'pixiv')]],
    danbooru: [[image('danbooru-exact', danbooru.id, { md5, preview: false }),
      image('danbooru-visual', danbooru.id, { width: 2000, height: 2000, size: 70_000 })]],
  };
  const client = {
    list: async ({ search, folder, page }) => {
      if (search === 'Shaft') return page ? { files: [shaft] } : { files: [], next: 'p2' };
      if (search === 'Danbooru') return { files: [danbooru] };
      return { files: lists[folder][page ? 1 : 0], next: lists[folder].length > 1 && !page ? 'p2' : '' };
    },
    image: async id => id,
    trash: () => assert.fail('The scan attempted to write to Drive'),
  };
  const plan = await scanIllustrationDuplicates(client, { ...callbacks,
    fingerprint: async id => patternedImage(id === 'other-composition' ? 25 : id === 'shaft-exact' ? 55 : id === 'danbooru-visual' ? 2 : 0),
  });
  assert.equal(plan.total, 5);
  assert.deepEqual(plan.rows.map(row => [row.exact, row.keeper.id, row.copies.map(file => file.id)]), [
    [true, 'shaft-exact', ['danbooru-exact']],
    [false, 'danbooru-visual', ['shaft-visual']],
  ]);
  assert.equal(plan.rows[1].reason, 'Maior resolução');
  assert.equal(plan.rows[1].copies[0].path, 'Shaft/Artist (123)');
});

test('reports a missing source and rejects ambiguous or overlapping roots', async () => {
  const list = async ({ search, folder }) => {
    if (search === 'Shaft') return { files: [shaft] };
    if (search === 'Danbooru') return { files: [] };
    return { files: folder === shaft.id ? [danbooru] : [] };
  };
  assert.equal((await scanIllustrationDuplicates({ list }, callbacks)).missing, 'Danbooru');
  await assert.rejects(scanIllustrationDuplicates({
    list: async query => query.search === 'Danbooru' ? { files: [danbooru, { ...danbooru, id: 'another' }] } : list(query),
  }, callbacks), /mais de uma pasta/);
  const nested = { ...danbooru, parent: shaft.id };
  await assert.rejects(scanIllustrationDuplicates({
    list: async query => query.search === 'Danbooru' || query.folder === shaft.id ? { files: [nested] } : list(query),
  }, callbacks), /árvores separadas/);
});

test('rejects an incomplete listing before producing a cleanup plan', async () => {
  await assert.rejects(scanIllustrationDuplicates({
    list: async ({ search }) => search === 'Shaft' ? { files: [shaft] } : search === 'Danbooru'
      ? { files: [danbooru] } : { files: [], next: 'same-page' },
  }, callbacks), /listagem do Drive ficou incompleta/);
});

test('applies only confirmed copies while checking that the keeper and target still match the review', async () => {
  const keeper = image('keep', shaft.id);
  const old = image('review', danbooru.id);
  const copy = image('copy', danbooru.id);
  const live = new Map([[keeper.id, { ...keeper, version: '2' }], [old.id, { ...old, version: '3' }], [copy.id, copy]]);
  const changes = [];
  const receipts = [];
  const client = {
    info: async id => live.get(id),
    trash: async file => {
      changes.push(file.id);
      return { ...file, trashed: true };
    },
  };
  const apply = () => trashIllustrationDuplicates(client, [{ keeper, copies: [old, copy] }], {
    ...callbacks, onResult: result => receipts.push(result),
  });
  await apply();
  assert.deepEqual(changes, []);
  assert.equal(receipts.filter(result => result.error).length, 2);
  live.set(keeper.id, keeper);
  await apply();
  assert.deepEqual(changes, [copy.id]);
  assert.equal(receipts.at(-1).file.trashed, true);
});
