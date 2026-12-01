import test from 'node:test';
import assert from 'node:assert/strict';
import { galleryTitle, namingViews, needsImageName, suggestedImageName } from '../src/rhea/iris/naming.mjs';
import { summarizeTags } from '../src/rhea/image-catalog-analysis.mjs';

const character = (name, score) => ({ characters: [{ name, score }] });

test('retains descriptive source names while recognizing opaque camera and media names', () => {
  for (const name of ['Qx9r2HqAs0lZP3.jpg', 'QWETxxmCNXAAsdf.jpg', '2345.png', 'f6cd64c1eb512ca7.webp', 'IMG_4623.jpg']) {
    assert.equal(needsImageName(name), true);
  }
  assert.equal(needsImageName('Night sky wallpaper.png'), false);
  assert.equal(galleryTitle({ name: '789.jpg', title: '789.jpg' }), '');
  assert.equal(galleryTitle({ name: '789.jpg', title: 'Night sky wallpaper' }), 'Night sky wallpaper');
});

test('crops opposite sides of tall or wide artwork without dropping the full image', () => {
  assert.deepEqual(namingViews(200, 100), [[0, 0, 200, 100], [0, 0, 120, 100], [80, 0, 120, 100]]);
  assert.deepEqual(namingViews(100, 200), [[0, 0, 100, 200], [0, 0, 100, 120], [0, 80, 100, 120]]);
  assert.equal(namingViews(100, 100).length, 1);
});

test('requires agreement for moderate scores and refuses strong conflicting views', () => {
  const first = character('first_character_(fictional_series)', 0.85);
  assert.equal(suggestedImageName([first]), null);
  assert.deepEqual(suggestedImageName([first, first]), { name: 'first character', score: 0.85, views: 2, kind: 'personagem' });
  assert.equal(suggestedImageName([character('first', 0.95), character('second', 0.94)]), null);
  assert.equal(suggestedImageName([{}, character('first', 0.99)]), null);
});

test('uses a distinct work when character views disagree and rejects generic or unsafe predictions', () => {
  const tags = ['general', 'sensitive', 'questionable', 'explicit'].map(name => ({ name, category: 9 }));
  tags.push({ name: 'fictional_work', category: 3 }, { name: 'first', category: 4 }, { name: 'second', category: 4 });
  const full = summarizeTags(tags, [0.9, 0.03, 0.03, 0.04, 0.93, 0.93, 0.1]);
  const crop = summarizeTags(tags, [0.9, 0.03, 0.03, 0.04, 0.91, 0.1, 0.94]);
  assert.equal(suggestedImageName([full, crop]).name, 'fictional work');
  for (const name of ['../', 'unknown', 'original']) assert.equal(suggestedImageName([character(name, 0.99)]), null);
  assert.equal(suggestedImageName([character('hero/../name', 0.99)]).name, 'hero .. name');
});
