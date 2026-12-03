import test from 'node:test';
import assert from 'node:assert/strict';
import { describeFingerprint, qualityFlags, reviewDuplicates, reviewRating } from '../src/rhea/image-review.mjs';

function fixture(transform, ratio = 1) {
  const pixels = new Uint8ClampedArray(24 * 24 * 4);
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 24; x++) {
      const color = transform(x, y);
      pixels.set([color, color, color, 255], (y * 24 + x) * 4);
    }
  }
  return describeFingerprint({ ratio, pixels });
}

test('groups exact copies and re-encoded copies, while keeping an edited frame separate', () => {
  const pattern = (x, y) => ((x < 12) === (y < 12)) ? 70 : 190;
  const files = [{ id: 'source', md5: 'a', size: 5 }, { id: 'exact', md5: 'a', size: 5 },
    { id: 'reencoded' }, { id: 'different-ratio' }, { id: 'edited-frame' }, { id: 'unseen' }];
  const samples = new Map([
    ['source', fixture(pattern)],
    ['reencoded', fixture((x, y) => pattern(x, y) + 3)],
    ['different-ratio', fixture(pattern, 1.4)],
    ['edited-frame', fixture((x, y) => x < 6 && y < 6 ? 145 : pattern(x, y))],
  ]);
  assert.deepEqual([...reviewDuplicates(files, samples)], [
    ['source', { exactGroup: 1, anchor: 'source' }],
    ['exact', { exactGroup: 1, anchor: 'source' }],
    ['reencoded', { exactGroup: undefined, anchor: 'source' }],
  ]);
});

test('detects technical quality hints and avoids calling similar blank canvases copies', () => {
  const empty = fixture(() => 250);
  const flat = fixture((x, y) => 110 + (x + y) / 8);
  assert.deepEqual(qualityFlags({ width: 300, height: 200 }, empty), ['Baixa resolução', 'Quase toda escura ou clara']);
  assert.deepEqual(qualityFlags({ width: 1200, height: 1000 }, flat), ['Pouco contraste e detalhe']);
  assert.equal(reviewDuplicates([{ id: 'a' }, { id: 'b' }], new Map([['a', empty], ['b', empty]])).size, 0);
});

test('ratings stay per image and a crop can flag a frame without clearing an explicit result', () => {
  assert.equal(reviewRating([{ rating: 'general' }]), 'general');
  assert.equal(reviewRating([{ rating: 'general' }, { rating: 'questionable' }]), 'questionable');
  assert.equal(reviewRating([{ rating: 'explicit' }, { rating: 'general' }]), 'explicit');
  assert.equal(reviewRating([{ rating: 'general' }, { rating: 'uncertain' }]), 'uncertain');
  assert.equal(reviewRating([]), null);
});
