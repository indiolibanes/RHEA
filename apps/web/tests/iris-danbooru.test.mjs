import assert from 'node:assert/strict';
import { test } from 'node:test';
import { irisRequest } from '../src/rhea/iris/server.mjs';

const secret = 'k'.repeat(40);
const makePost = (id, rating, tags = '') => ({ id, rating, tag_string: tags,
  tag_string_character: 'test_character', tag_string_artist: 'test_artist',
  file_url: 'https://cdn.donmai.us/original/aa/bb/' + id + '.jpg', file_size: 100 });
const posts = [makePost(4, 'g', 'test_character'), makePost(3, 'g', 'ai-generated'),
  makePost(2, 'q', 'test_character'), makePost(1, 'e', 'ai_generated')];
async function scan(options = {}, url = 'https://danbooru.donmai.us/posts?tags=test_artist') {
  return irisRequest(new Request('https://rhea.example/api/rhea/iris', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rhea.example' },
    body: JSON.stringify({ mode: 'scan', url, ...options }),
  }), { sub: 'owner', secret });
}

test('Danbooru filters apply to list and single posts, preserving source tags', async () => {
  const old = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async url => {
    seen.push(String(url));
    return Response.json(String(url).includes('/posts/1.json') ? posts[3] : posts);
  };
  try {
    let response = await scan();
    assert.equal(response.status, 200);
    let body = await response.json();
    assert.deepEqual(body.items.map(x => x.rating), ['g', 'g']);
    assert.match(new URL(seen[0]).searchParams.get('tags'), /rating:g/);
    assert.deepEqual(body.items[0].tags, ['test_character']);
    assert.ok(body.items[0].token);
    response = await scan({ hideAdult: false, hideAi: true });
    body = await response.json();
    assert.deepEqual(body.items.map(x => x.rating), ['g', 'q']);
    assert.doesNotMatch(new URL(seen.at(-1)).searchParams.get('tags'), /rating:g/);
    response = await scan({ hideAdult: true }, 'https://danbooru.donmai.us/posts/1');
    assert.deepEqual((await response.json()).items, []);
    response = await scan({ hideAdult: false, hideAi: true }, 'https://danbooru.donmai.us/posts/1');
    assert.deepEqual((await response.json()).items, []);
  } finally { globalThis.fetch = old; }
});

test('the 60 MB limit accepts the boundary and excludes larger files', async () => {
  const old = globalThis.fetch;
  const atLimit = { ...makePost(8, 'g'), file_size: 60_000_000 };
  const oversized = { ...makePost(7, 'g'), file_size: 60_000_001 };
  globalThis.fetch = async () => Response.json([atLimit, oversized]);
  try {
    const body = await (await scan()).json();
    assert.ok(body.items[0].token);
    assert.equal(body.items[1].token, null);
  } finally { globalThis.fetch = old; }
});
