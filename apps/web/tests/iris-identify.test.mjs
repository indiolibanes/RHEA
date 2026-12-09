import test from 'node:test';
import assert from 'node:assert/strict';
import { danbooruTitle, identifyOnline, parseIqdb, parseSauceNao } from '../src/rhea/iris/identify.mjs';

// Synthetic responses shaped like IQDB, SauceNAO and Danbooru.
const iqdb = '<table><tr><th>Your image</th></tr></table>' +
  '<table><tr><th>Best match</th></tr><tr><td><a href="//danbooru.donmai.us/post/show/111"></a></td></tr><tr><td>93% similarity</td></tr></table>' +
  '<table><tr><td><a href="//danbooru.donmai.us/posts/222"></a></td></tr><tr><td>40% similarity</td></tr></table>';
const post = { tag_string_character: 'kafka_(honkai:_star_rail)', tag_string_copyright: 'honkai:_star_rail' };
const thumb = new Blob([new Uint8Array([0xff, 0xd8, 0xff])]);

test('names characters and an unambiguous work from Danbooru tags', () => {
  assert.equal(danbooruTitle(post), 'Kafka (Honkai Star Rail)');
  assert.equal(danbooruTitle({ tag_string_character: 'a_(x) b_(y)', tag_string_copyright: 'x y' }), 'A, B');
  assert.equal(danbooruTitle({ tag_string_character: '', tag_string_copyright: 'x' }), null);
  assert.equal(danbooruTitle({ tag_string_character: 'a b c d' }), null);
});

test('keeps only strong matches and reads both IQDB link forms', () => {
  assert.deepEqual(parseIqdb(iqdb), [{ id: 111, similarity: 93 }]);
  assert.deepEqual(parseIqdb(iqdb.replace('post/show/111', 'posts/111')), [{ id: 111, similarity: 93 }]);
  assert.deepEqual(parseIqdb('<table><td>No relevant matches</td></table>'), []);
  assert.deepEqual(parseSauceNao({ results: [{ header: { similarity: '91.2' }, data: { danbooru_id: 5 } },
    { header: { similarity: '60' }, data: { danbooru_id: 6 } }] }), [{ id: 5, similarity: 91.2 }]);
});

test('uploads the thumbnail, falls back to IQDB and explains an empty result', async () => {
  const posted = [];
  const quiet = async () => { throw new Error('unused'); };
  const sendJson = async (url, form) => {
    posted.push([new URL(url).hostname, form.get('file') instanceof Blob]);
    const error = new Error('pause'); error.status = 429; throw error;
  };
  const sendText = async (url, form) => { posted.push([new URL(url).hostname, form.get('service[]')]); return iqdb; };
  const readJson = async () => post;
  const found = await identifyOnline({ blob: thumb }, { readJson, readText: quiet, sendJson, sendText, sauceKey: 'k' });
  assert.deepEqual(found.match, { name: 'Kafka (Honkai Star Rail)', kind: 'IQDB · Danbooru', score: 0.93, page: 'https://danbooru.donmai.us/posts/111' });
  assert.deepEqual(found.notes, ['SauceNAO pediu uma pausa']);
  assert.deepEqual(posted, [['saucenao.com', true], ['iqdb.org', '1']]);

  const empty = await identifyOnline({ blob: thumb }, { readJson, readText: quiet, sendJson: quiet, sendText: async () => '<table><td>No relevant matches</td></table>' });
  assert.equal(empty.match, null);
  assert.deepEqual(empty.notes, ['SauceNAO sem chave', 'IQDB sem correspondência']);

  const noCharacter = await identifyOnline({ url: 'https://x.test/a.png' }, { readJson: async () => ({ tag_string_character: '' }), readText: async () => iqdb });
  assert.equal(noCharacter.match, null);
  assert.ok(noCharacter.notes.includes('IQDB achou o post, sem personagem nas etiquetas'));

  const blocked = Object.assign(new Error('pause'), { status: 429 });
  await assert.rejects(identifyOnline({ url: 'https://x.test/a.png' }, { readJson, readText: async () => { throw blocked; } }), { status: 429 });
});

test('other names come from Danbooru tags and wiki pages, characters and works only', async () => {
  const { otherNames } = await import('../src/rhea/iris/identify.mjs');
  const asked = [];
  const readJson = async url => {
    asked.push(decodeURIComponent(url));
    if (url.includes('/tags.json') && url.includes('marcille*')) {
      return [{ name: 'marcille_donato', category: 4, post_count: 4000 }, { name: 'marcille_(cosplay)', category: 0, post_count: 3 }];
    }
    if (url.includes('/tags.json')) return [];
    if (url.includes('marcille_donato')) return [{ title: 'marcille_donato', other_names: ['マルシル', 'マルシル・ドナトー', 'https://example.com'] }];
    return [];
  };
  assert.deepEqual(await otherNames('Marcille', { readJson }), [
    { name: 'Marcille Donato', tag: 'marcille_donato', kind: 'character', posts: 4000, source: 'danbooru',
      aliases: ['Marcille Donato', 'マルシル', 'マルシル・ドナトー'] },
  ]);
  assert.ok(asked.some(url => url.includes('search[name_or_alias_matches]=marcille*')));
  // Nothing on the first word: a later word is tried; an unknown name gives an empty list (possibly an OC).
  asked.length = 0;
  assert.deepEqual(await otherNames('Dreamland', { readJson }), []);
  assert.deepEqual(asked.filter(url => url.includes('tags.json')).map(url => /matches\]=([^&]+)/.exec(url)[1]), ['dreamland*', '*_dreamland*']);
  assert.ok(asked.some(url => url.startsWith('https://api.jikan.moe/v4/characters?q=Dreamland')));
  assert.deepEqual(await otherNames('x', { readJson }), []);
});

test('MyAnimeList adds kanji names and nicknames, merges with Danbooru, and stands in when Danbooru is down', async () => {
  const { otherNames } = await import('../src/rhea/iris/identify.mjs');
  const jikan = { data: [
    { mal_id: 1, name: 'Marcille Donato', name_kanji: 'マルシル・ドナトー', nicknames: ['Marci'], favorites: 900 },
    { mal_id: 2, name: 'Unrelated Person', name_kanji: '', nicknames: [], favorites: 5 },
  ] };
  const anime = { data: [{ anime: { title: 'Dungeon Meshi' } }] };
  const both = async url => url.includes('jikan') ? (url.includes('/anime') ? anime : jikan)
    : url.includes('tags.json') ? (url.includes('marcille*') ? [{ name: 'marcille_donato', category: 4, post_count: 4000 }] : [])
    : [{ other_names: ['マルシル'] }];
  const merged = await otherNames('marcille', { readJson: both });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].aliases, ['Marcille Donato', 'マルシル', 'マルシル・ドナトー', 'Marci']);
  const down = async url => { if (url.includes('danbooru')) throw new Error('A fonte recusou o acesso'); return both(url); };
  const [mal] = await otherNames('marcille', { readJson: down });
  assert.deepEqual([mal.source, mal.kind, mal.work, mal.name], ['myanimelist', 'character', 'Dungeon Meshi', 'Marcille Donato']);
  // Family-name-first entries are searched in both orders.
  const family = async url => url.includes('jikan') ? (url.includes('/anime') ? { data: [] }
    : { data: [{ mal_id: 3, name: 'Donato, Marcille', name_kanji: '', nicknames: [] }] }) : [];
  assert.deepEqual((await otherNames('marcille', { readJson: family }))[0].aliases, ['Marcille Donato', 'Donato, Marcille']);
  await assert.rejects(otherNames('marcille', { readJson: async () => { throw new Error('offline'); } }));
});
