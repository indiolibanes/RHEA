import assert from 'node:assert/strict';
import { test } from 'node:test';
import { archiveFolders, zipEntryName } from '../src/rhea/iris/archive.mjs';
import { contentMetadata, visibleContent } from '../src/rhea/iris/content.mjs';
import { mergeHistory } from '../src/rhea/iris/history.mjs';
import { structuredEvidence } from '../src/rhea/iris/strategies.mjs';

test('archive folders keep artist attribution across classifications without using character names as paths', () => {
  const folder = archiveFolders();
  const artists = [{ name: '夜明け', id: '124' }];
  const item = { platform: 'pixiv', name: '456_p0.jpg', artists, characters: ['A character'] };
  assert.equal(folder(item), '夜明け (124)');
  assert.equal(folder({ ...item, adult: true }), 'R18/夜明け (124)');
  assert.equal(folder({ ...item, ai: true }), 'AI/夜明け (124)');
  assert.equal(folder({ ...item, adult: true, ai: true }), 'R18/AI/夜明け (124)');
  assert.equal(folder({ ...item, ai: true, sourceDeleted: true }), 'Para revisar/AI/夜明け (124)');
  assert.equal(folder({ artists: [{ name: 'Para revisar' }] }), '_Para revisar');
  assert.equal(folder({ artists: [], adult: true }), 'R18/Artista não identificado');
  assert.equal(folder({ artists: [{ name: 'AI' }] }), '_AI');
  assert.equal(folder({ artists: [{ name: 'A/B' }] }), 'A_B');
  assert.equal(folder({ artists: [{ name: 'A\\B' }] }), 'A_B (2)');
  assert.equal(folder({ artists: [{ name: 'colab' }, { name: 'artista' }] }), 'artista & colab');
  assert.equal(zipEntryName(folder(item), 1, item, 'A character', 'image/jpeg'), '夜明け (124)/A character 456_p0.jpg');
  assert.equal(zipEntryName(folder(item), 1, item, '', 'image/jpeg'), '夜明け (124)/456_p0.jpg');
  const long = { name: 'file.png', artists: [{ name: '🎨'.repeat(100) }] };
  const path = zipEntryName(folder(long), 1, long, '漢'.repeat(200), 'image/png');
  assert.ok(path.split('/').every(segment => Buffer.byteLength(segment) <= 255));
});

test('public portfolio metadata travels with each image and does not treat a title containing AI as a tag', () => {
  const portfolio = { '@graph': [
    { '@type': 'VisualArtwork', creator: { name: 'Rita' }, isFamilyFriendly: false,
      keywords: ['AI-generated'], characters: ['Uma personagem'], image: '/first.jpg' },
    { '@type': 'VisualArtwork', name: 'Conversando sobre AI', creator: { name: 'Lia' }, image: '/second.jpg' },
    { '@type': 'ImageObject', creator: { name: 'Lia' }, digitalSourceType: 'https://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia', contentUrl: '/third.jpg' },
  ] };
  const { images } = structuredEvidence(JSON.stringify(portfolio));
  assert.deepEqual(images.map(({ value, adult, ai, credit }) => [value, adult, ai, credit]).sort(), [
    ['/first.jpg', true, true, 'Rita'], ['/second.jpg', null, null, 'Lia'], ['/third.jpg', null, true, 'Lia'],
  ]);
  assert.deepEqual(images.find(item => item.value === '/first.jpg').characters, ['Uma personagem']);
  assert.deepEqual(images.filter(item => visibleContent(item, { hideAdult: true, hideAi: true })).map(item => item.value), ['/second.jpg']);
  assert.equal(contentMetadata({ rating: 'general', tags: ['R-18'] }).adult, true);
  assert.equal(contentMetadata({ rating: 'general' }).ai, null);
});

test('favoriting alone never records a download and older updates preserve the latest launch', () => {
  const favorite = mergeHistory({}, { favoritedAt: 10 });
  assert.deepEqual(favorite, { favoritedAt: 10, sourceAt: null, downloadAt: null });
  const downloaded = mergeHistory(favorite, { sourceAt: 12, downloadAt: 30 });
  assert.deepEqual(mergeHistory(downloaded, { favoritedAt: 14, downloadAt: 25 }), downloaded);
});
