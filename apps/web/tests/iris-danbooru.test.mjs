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
  return request({ mode: 'scan', url, ...options });
}

async function request(data, settings = {}) {
  return irisRequest(new Request('https://rhea.example/api/rhea/iris', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rhea.example' },
    body: JSON.stringify(data),
  }), { sub: 'owner', secret, ...settings });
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

test('Danbooru favorites require a signed image and the configured owner and send credentials only to the favorite endpoint', async () => {
  const old = globalThis.fetch;
  const settings = { danbooruFavorites: JSON.stringify({ sub: 'owner', username: 'fixture', apiKey: 'test-key-1234567890' }) };
  const favorites = [];
  globalThis.fetch = async (href, init) => {
    const url = new URL(href);
    const headers = new Headers(init.headers);
    if (url.pathname === '/favorites.json') {
      favorites.push(href);
      assert.equal(url.origin, 'https://danbooru.donmai.us');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.body.get('post_id'), '4');
      assert.equal(headers.get('Authorization'), 'Basic ' + btoa('fixture:test-key-1234567890'));
      return Response.json({ id: 4 });
    }
    assert.equal(headers.get('Authorization'), null);
    return Response.json([posts[0]]);
  };
  try {
    const scanData = { mode: 'scan', url: 'https://danbooru.donmai.us/posts?tags=test_artist' };
    const collection = await (await request(scanData, settings)).json();
    assert.equal(collection.canFavoriteAtSource, true);
    assert.deepEqual(collection.items[0].artists, [{ name: 'test_artist' }]);
    assert.deepEqual(collection.items[0].characters, ['test_character']);
    const data = { mode: 'favorite', token: collection.items[0].token };
    assert.equal((await request(data)).status, 403);
    assert.equal((await request(data, { ...settings, sub: 'someone-else' })).status, 403);
    const safe = await (await request({ ...scanData, url: scanData.url.replace('danbooru.', 'safebooru.') }, settings)).json();
    assert.equal(safe.canFavoriteAtSource, false);
    assert.equal((await request({ ...data, token: safe.items[0].token }, settings)).status, 403);
    assert.equal(favorites.length, 0);
    assert.deepEqual(await (await request(data, settings)).json(), { saved: true });
    assert.equal(favorites.length, 1);
  } finally { globalThis.fetch = old; }
});

test('a source refusal names the host and whether automated access was blocked', async () => {
  const old = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('blocked', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    let response = await scan();
    assert.equal(response.status, 403);
    let { error } = await response.json();
    assert.match(error, /danbooru\.donmai\.us, HTTP 403, proteção contra acesso automatizado/);
    globalThis.fetch = async () => new Response('login', { status: 401 });
    response = await scan();
    ({ error } = await response.json());
    assert.match(error, /HTTP 401, pode exigir login ou permissão/);
    assert.match(error, /não contorna bloqueios/);
  } finally { globalThis.fetch = old; }
});
