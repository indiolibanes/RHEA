import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionScan, collectionTopics, collectionWorks, readCollection } from '../src/rhea/library/collection.mjs';

const cursor = 'page.' + 'a'.repeat(43);
const topicId = 32;
const channelId = '12345';
const fixture = (id, kind = 'document', fields = {}) => ({ id, kind, ...fields });

test('the pilot includes organized letters and numbers, excluding source topics, repairs and ambiguous targets', () => {
  const topics = [
    { id: 1, title: 'Requests' }, { id: 5, title: 'Letter C' }, { id: 10, title: 'Letter A [NEW]' },
    { id: 11, title: 'Letra A [NEW]' }, { id: 20, title: 'Letter C [NEW] [REPAIR 32]' },
    { id: 30, title: 'Numbers 0-9 [NEW]' }, { id: topicId, title: 'Letter C [NEW]' },
    { id: 40, title: 'Letter β [NEW]' },
  ];
  assert.deepEqual(collectionTopics(topics).map(topic => [topic.letter, topic.id]), [['B', 40], ['C', topicId], ['#', 30]]);
});

test('reads only the requested topic, resumes a paused scan and validates the next page', async () => {
  const first = Response.json({ state: 'forum_page', forum: {
    channelId, topicId, next: cursor, posts: [fixture(42)],
  } });
  const pause = Response.json({ state: 'rate_limited', retryAfter: 5 }, { status: 429 });
  const wrong = Response.json({ state: 'forum_page', forum: {
    channelId, topicId: 33, next: null, posts: [fixture(41)],
  } });
  const last = Response.json({ state: 'forum_page', forum: {
    channelId, topicId, next: null, posts: [fixture(41)],
  } });
  const replies = [first, pause, wrong, last];
  const scan = collectionScan(channelId);
  const calls = [];
  const read = () => readCollection('/api/relay/telegram-mtproto', scan, { topicId,
    async fetcher(path, { method, body }) {
      assert.equal(path, '/api/relay/telegram-mtproto?op=forumpage');
      assert.equal(method, 'POST');
      calls.push(JSON.parse(body));
      return replies.shift();
    },
  });
  assert.deepEqual(await read(), { state: 'rate_limited', retryAfter: 5 });
  assert.deepEqual(await read(), { state: 'forum_changed' });
  assert.deepEqual(await read(), { state: 'complete' });
  assert.deepEqual(calls, [null, cursor, cursor, cursor].map(page => ({ topicId, cursor: page })));
  assert.deepEqual([...scan.items.keys()], [42, 41]);
});

test('uses Telegram captions and filenames and retains documents with an unknown title', () => {
  const catalog = collectionWorks([
    fixture(41, 'document', { filename: 'unidentified.mkv' }),
    fixture(42, 'cover', { caption: 'Series: Copper Sky\nFicha técnica · Copper Sky\nSérie de TV' }),
    fixture(43, 'document', { filename: '[Fixture] Copper Sky S01E03.mkv' }),
    fixture(44, 'document', { filename: '[Fixture] Copper Sky S01E01.mkv' }),
  ]);
  assert.equal(catalog.works.length, 1);
  assert.deepEqual(catalog.works[0].covers.map(post => post.id), [42]);
  assert.deepEqual(catalog.works[0].posts.map(post => post.episode), [1, 3]);
  assert.deepEqual(catalog.unclassified.map(post => post.id), [41]);
});
