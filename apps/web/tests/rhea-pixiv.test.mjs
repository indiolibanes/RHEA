import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PixivPause, artistFolder, artistId, artistLink, artworkId, artworkLink, parseAuthors, planImages } from '../src/rhea/pixiv.mjs';

test('artwork ids come from the end of Pixiv-style names and skip camera names', () => {
  assert.equal(artworkId('12345678_p0.png'), '12345678');
  assert.equal(artworkId('Título qualquer 987654321.jpg'), '987654321');
  assert.equal(artworkId('Título 987654321 p12.webp'), '987654321');
  assert.equal(artworkId('IMG_20240131.jpg'), null);
  assert.equal(artworkId('PXL_20240131_120000123.jpg'), null);
  assert.equal(artworkId('Screenshot 20240131.png'), null);
  assert.equal(artworkId('notas 123.txt'), null);
  assert.equal(artworkId('sem-id.png'), null);
  assert.equal(artworkId('0123_p0.png'), null);
  assert.equal(artworkId('1'.repeat(21) + '.png'), null);
});

test('artist folders hold "Nome (ID)" and are rebuilt with safe, short names', () => {
  assert.equal(artistId('Artista Sintético (4242)'), '4242');
  assert.equal(artistId('Sem id'), null);
  assert.equal(artistId('Artista (0)'), null);
  assert.equal(artistFolder('A<b>c:d', '77'), 'A_b_c_d (77)');
  assert.equal(artistFolder('  ..  ', '77'), 'Pixiv (77)');
  assert.equal(artistFolder('é'.repeat(100), '5'), 'é'.repeat(70) + ' (5)');
  assert.throws(() => artistFolder('x', 'abc'));
  assert.equal(artworkLink('123'), 'https://www.pixiv.net/artworks/123');
  assert.equal(artistLink('123'), 'https://www.pixiv.net/users/123');
  assert.equal(artistLink('12/3'), null);
});

test('the Pixiv payload must name the author of the work asked for', () => {
  const body = { id: '100', userId: '7', userName: 'Autora Sintética', userIllusts: {
    101: { id: '101', userId: '7', userName: 'Autora Sintética' }, 102: { id: '102', userId: '8', userName: 'Outra' }, 103: null } };
  const found = parseAuthors({ error: false, body }, '100', new Set(['101', '102', '103', '999']));
  assert.deepEqual([...found.keys()], ['100', '101']);
  assert.deepEqual(found.get('101'), { id: '7', name: 'Autora Sintética' });
  assert.equal(parseAuthors({ error: true }, '100').size, 0);
  assert.throws(() => parseAuthors({ error: false, body: { ...body, id: '999' } }, '100'), PixivPause);
  assert.throws(() => parseAuthors({ error: false, body: { ...body, userId: 'x' } }, '100'), PixivPause);
  assert.throws(() => parseAuthors({ body }, '100'), PixivPause);
});

test('the plan keeps ambiguous, unknown and pending images in place', () => {
  const file = name => ({ id: name, name });
  const files = [file('1_p0.png'), file('2_p0.png'), file('3_p0.png'), file('4_p0.png'), file('IMG_20240131.jpg'), file('nota.txt'), file('5_p0.png')];
  const plan = planImages(files, {
    index: new Map([['1', new Set(['7'])], ['2', new Set(['7', '8'])]]),
    remote: new Map([['3', { id: '9', name: 'Nova' }]]), unavailable: new Set(['4']),
  });
  const byName = Object.fromEntries(plan.map(row => [row.file.name, row]));
  assert.equal(plan.length, 6, 'non-images are ignored');
  assert.equal(byName['1_p0.png'].state, 'ready');
  assert.equal(byName['1_p0.png'].folder, null, 'an existing artist folder is reused by id');
  assert.equal(byName['2_p0.png'].state, 'ambiguous');
  assert.deepEqual([byName['3_p0.png'].state, byName['3_p0.png'].folder], ['ready', 'Nova (9)']);
  assert.equal(byName['4_p0.png'].state, 'unavailable');
  assert.equal(byName['5_p0.png'].state, 'pending');
  assert.equal(byName['IMG_20240131.jpg'].state, 'no-id');
});

test('the server lookup sends only the work id and turns Pixiv limits into a pause', async () => {
  const { lookupAuthors } = await import('../src/rhea/pixiv-lookup.mjs');
  const seen = [];
  const reply = (status, body, headers = {}) => async (url, options) => {
    seen.push({ url, options });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
  const payload = { error: false, body: { id: '100', userId: '7', userName: 'Autora Sintética', userIllusts: { 101: { id: '101', userId: '7', userName: 'Autora Sintética' } } } };
  const found = await lookupAuthors('100', ['101', 'x'], reply(200, payload));
  assert.deepEqual(found.authors, [{ work: '100', artist: '7', name: 'Autora Sintética' }, { work: '101', artist: '7', name: 'Autora Sintética' }]);
  assert.equal(seen[0].url, 'https://www.pixiv.net/ajax/illust/100');
  assert.equal(seen[0].options.redirect, 'manual');
  assert.equal(seen[0].options.credentials, 'omit');
  assert.equal((await lookupAuthors('100', [], reply(404, '{}'))).gone, true);
  await assert.rejects(() => lookupAuthors('100', [], reply(429, '{}', { 'Retry-After': '120' }), 1000),
    error => error instanceof PixivPause && error.retryAfter === 121_000);
  await assert.rejects(() => lookupAuthors('100', [], reply(200, 'não é json')), PixivPause);
  await assert.rejects(() => lookupAuthors('100', [], reply(302, '')), PixivPause);
  await assert.rejects(() => lookupAuthors('../x', [], reply(200, payload)), PixivPause);
});
