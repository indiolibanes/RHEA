import test from 'node:test';
import assert from 'node:assert/strict';
import { danbooruTitle, identifyOnline, parseIqdb, parseSauceNao } from '../src/rhea/iris/identify.mjs';

// Synthetic responses shaped like IQDB, SauceNAO and Danbooru.
const iqdb = '<table><tr><th>Your image</th></tr></table>' +
  '<table><tr><th>Best match</th></tr><tr><td><a href="//danbooru.donmai.us/posts/111"></a></td></tr><tr><td>93% similarity</td></tr></table>' +
  '<table><tr><td><a href="//danbooru.donmai.us/posts/222"></a></td></tr><tr><td>40% similarity</td></tr></table>';
const post = { tag_string_character: 'kafka_(honkai:_star_rail)', tag_string_copyright: 'honkai:_star_rail' };

test('names characters and an unambiguous work from Danbooru tags', () => {
  assert.equal(danbooruTitle(post), 'Kafka (Honkai Star Rail)');
  assert.equal(danbooruTitle({ tag_string_character: 'a_(x) b_(y)', tag_string_copyright: 'x y' }), 'A, B');
  assert.equal(danbooruTitle({ tag_string_character: '', tag_string_copyright: 'x' }), null);
  assert.equal(danbooruTitle({ tag_string_character: 'a b c d' }), null);
});

test('keeps only strong IQDB and SauceNAO matches', () => {
  assert.deepEqual(parseIqdb(iqdb), [{ id: 111, similarity: 93 }]);
  assert.deepEqual(parseIqdb('<table><td>No relevant matches</td></table>'), []);
  assert.deepEqual(parseSauceNao({ results: [{ header: { similarity: '91.2' }, data: { danbooru_id: 5 } },
    { header: { similarity: '60' }, data: { danbooru_id: 6 } }] }), [{ id: 5, similarity: 91.2 }]);
});

test('tries SauceNAO, falls back to IQDB and reports a pause only when nothing matched', async () => {
  const asked = [];
  const readJson = async url => {
    asked.push(new URL(url).hostname);
    if (url.includes('saucenao')) { const error = new Error('pause'); error.status = 429; throw error; }
    return post;
  };
  const readText = async () => iqdb;
  const match = await identifyOnline('https://cdn.example.com/a.png', { readJson, readText, sauceKey: 'k' });
  assert.deepEqual(match, { name: 'Kafka (Honkai Star Rail)', kind: 'IQDB · Danbooru', score: 0.93, page: 'https://danbooru.donmai.us/posts/111' });
  assert.deepEqual(asked, ['saucenao.com', 'danbooru.donmai.us']);
  await assert.rejects(identifyOnline('https://cdn.example.com/a.png', { readJson, readText: async () => '', sauceKey: 'k' }), { status: 429 });
});
