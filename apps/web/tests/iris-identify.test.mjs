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
