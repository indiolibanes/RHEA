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
    assert.equal(new URL(seen[0]).searchParams.get('tags'), 'test_artist');
    assert.deepEqual(body.omissions.map(({ postId, reason }) => [postId, reason]),
      [[2, 'adult_filter'], [1, 'adult_filter']]);
    assert.equal(body.omissions[0].preview, undefined);
    assert.equal(body.omissions[0].token, undefined);
    assert.deepEqual(body.items[0].tags, ['test_character']);
    assert.ok(body.items[0].token);
    response = await scan({ hideAdult: false, hideAi: true });
    body = await response.json();
    assert.deepEqual(body.items.map(x => x.rating), ['g', 'q']);
    assert.doesNotMatch(new URL(seen.at(-1)).searchParams.get('tags'), /rating:g/);
    assert.deepEqual(body.omissions.map(({ postId, reason }) => [postId, reason]), [[3, 'ai_filter'], [1, 'ai_filter']]);
    await scan({ hideAdult: false }, 'https://danbooru.donmai.us/posts?tags=test_artist+rating%3Ag');
    assert.equal(new URL(seen.at(-1)).searchParams.get('tags'), 'test_artist rating:g');
    response = await scan({ hideAdult: true }, 'https://danbooru.donmai.us/posts/1');
    assert.deepEqual((await response.json()).items, []);
    response = await scan({ hideAdult: false, hideAi: true }, 'https://danbooru.donmai.us/posts/1');
    assert.deepEqual((await response.json()).items, []);
  } finally { globalThis.fetch = old; }
});

test('Danbooru accounts for the exact missing post when 44 of 45 originals are selectable', async () => {
  const old = globalThis.fetch;
  const fixture = Array.from({ length: 45 }, (_, index) => makePost(index + 1, 'g'));
  delete fixture[24].file_url;
  globalThis.fetch = async () => Response.json(fixture);
  try {
    const body = await (await scan()).json();
    assert.equal(body.items.length, 44);
    assert.ok(body.items.every(item => item.token && item.postId !== 25));
    assert.deepEqual(body.omissions, [{
      postId: 25, page: 'https://danbooru.donmai.us/posts/25', reason: 'missing_original',
    }]);

    fixture[0].is_deleted = true;
    fixture[1].is_banned = true;
    fixture[2].file_url = 'https://cdn.donmai.us/original/aa/bb/3.webm';
    fixture[3].file_url = 'https://other.example/4.jpg';
    fixture[4].rating = 'unknown';
    const restricted = await (await scan()).json();
    assert.equal(restricted.items.length, 39);
    assert.deepEqual(Object.fromEntries(restricted.omissions.map(({ postId, reason }) => [postId, reason])), {
      1: 'deleted_available', 2: 'restricted', 3: 'unsupported_format', 4: 'invalid_original',
      5: 'unknown_rating', 25: 'missing_original',
    });
  } finally { globalThis.fetch = old; }
});

test('deleted posts can enter an opted-in ZIP only with an exposed original and the current filters', async () => {
  const old = globalThis.fetch;
  const marked = { ...makePost(9, 'g', 'ai_assisted'), is_deleted: true };
  const sensitive = { ...makePost(8, 'q'), is_deleted: true };
  const restricted = { ...makePost(7, 'g'), is_deleted: true, is_banned: true };
  const originalMissing = { ...makePost(6, 'g'), is_deleted: true, file_url: null };
  const previewOnly = { ...makePost(5, 'g'), is_deleted: true,
    file_url: 'https://cdn.donmai.us/sample/aa/bb/5.jpg' };
  const fixture = [marked, sensitive, restricted, originalMissing, previewOnly, makePost(4, 'g')];
  const requested = [];
  globalThis.fetch = async href => {
    const path = new URL(href);
    if (path.hostname === 'cdn.donmai.us') {
      requested.push(path.href);
      return new Response(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), { headers: { 'Content-Type': 'image/jpeg' } });
    }
    return Response.json(path.pathname === '/posts/9.json' ? marked : fixture);
  };
  const settings = { danbooruFavorites: JSON.stringify({ sub: 'owner', username: 'fixture', apiKey: 'test-key-1234567890' }) };
  try {
    const baseline = await (await scan()).json();
    assert.deepEqual(baseline.items.map(item => item.postId), [4]);
    assert.deepEqual(baseline.omissions.map(({ postId, reason }) => [postId, reason]), [
      [9, 'deleted_available'], [8, 'deleted_available'], [7, 'restricted'], [6, 'deleted'], [5, 'deleted'],
    ]);
    const optedIn = await (await scan({ includeDeleted: true })).json();
    assert.deepEqual(optedIn.items.map(item => item.postId), [9, 4]);
    assert.equal(optedIn.items[0].sourceDeleted, true);
    assert.equal(optedIn.items[0].ai, true);
    const media = await request({ mode: 'file', token: optedIn.items[0].token });
    assert.equal(media.status, 200);
    await media.arrayBuffer();
    assert.deepEqual(requested, [marked.file_url]);
    assert.equal((await request({ mode: 'favorite', token: optedIn.items[0].token }, settings)).status, 403);
    const filtered = await (await scan({ includeDeleted: true, hideAi: true })).json();
    assert.deepEqual(filtered.items.map(item => item.postId), [4]);
    assert.equal(filtered.omissions.find(item => item.postId === 9).reason, 'ai_filter');
    assert.equal(filtered.omissions.find(item => item.postId === 8).reason, 'adult_filter');
    const watched = await (await scan({ after: 1, includeDeleted: true })).json();
    assert.deepEqual(watched.items.map(item => item.postId), [4]);
    const direct = await (await scan({ includeDeleted: true }, 'https://danbooru.donmai.us/posts/9')).json();
    assert.ok(direct.items[0].token);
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

test('Danbooru search credentials and account identification are scoped to the owner and origin', async () => {
  const old = globalThis.fetch;
  const settings = {
    danbooruRead: JSON.stringify({ sub: 'owner', username: 'fixture', apiKey: 'test-key-1234567890' }),
    danbooruUserId: '12345',
  };
  const calls = [];
  globalThis.fetch = async (href, init) => {
    const headers = new Headers(init.headers);
    calls.push({ url: new URL(href), auth: headers.get('Authorization'), agent: headers.get('User-Agent'), redirect: init.redirect });
    if (String(href).includes('/posts/4.json')) return Response.redirect('https://example.com/posts/4.json', 302);
    return Response.json([posts[0]]);
  };
  try {
    const url = 'https://danbooru.donmai.us/posts?tags=test_artist';
    const data = { mode: 'scan', url };
    const collection = await (await request(data, settings)).json();
    assert.equal(collection.items.length, 1);
    assert.equal(collection.canFavoriteAtSource, false);
    assert.equal(calls[0].auth, 'Basic ' + btoa('fixture:test-key-1234567890'));
    assert.match(calls[0].agent, /^RHEA-Iris\/.+\(user #12345\)$/);
    assert.equal(calls[0].url.searchParams.has('api_key'), false);
    await request(data, { ...settings, sub: 'someone-else' });
    await request({ ...data, url: url.replace('danbooru.', 'safebooru.') }, settings);
    assert.deepEqual(calls.slice(1).map(call => call.auth), [null, null]);
    assert.ok(calls.slice(1).every(call => !call.agent.includes('user #')));
    const response = await request({ ...data, url: 'https://danbooru.donmai.us/posts/4' }, settings);
    assert.equal(response.status, 502);
    assert.equal(calls.at(-1).redirect, 'manual');
    assert.equal(calls.length, 4);
  } finally { globalThis.fetch = old; }
});

test('a source refusal distinguishes a confirmed challenge from a generic Cloudflare response', async () => {
  const old = globalThis.fetch;
  const settings = {
    danbooruRead: JSON.stringify({ sub: 'owner', username: 'fixture', apiKey: 'test-key-1234567890' }),
    danbooruUserId: '12345',
  };
  const data = { mode: 'scan', url: 'https://danbooru.donmai.us/posts?tags=test_artist' };
  try {
    globalThis.fetch = async () => new Response('blocked', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    let response = await scan();
    assert.equal(response.status, 403);
    let { error } = await response.json();
    assert.match(error, /danbooru\.donmai\.us, HTTP 403, desafio de acesso confirmado/);
    assert.match(error, /Configure uma chave de API/);
    response = await request(data, settings);
    ({ error } = await response.json());
    assert.match(error, /O desafio impediu a Íris de confirmar a autenticação/);
    globalThis.fetch = async () => new Response('permission', { status: 403, headers: { server: 'cloudflare' } });
    response = await scan();
    ({ error } = await response.json());
    assert.match(error, /HTTP 403, pode exigir login ou permissão/);
    globalThis.fetch = async () => new Response('login', { status: 401 });
    response = await scan();
    ({ error } = await response.json());
    assert.match(error, /HTTP 401, pode exigir login ou permissão/);
    assert.match(error, /Configure uma chave de API/);
    response = await request(data, settings);
    ({ error } = await response.json());
    assert.match(error, /O Danbooru recusou a autenticação/);
  } finally { globalThis.fetch = old; }
});

test('Danbooru originals use the owner identification at the CDN without forwarding credentials', async () => {
  const old = globalThis.fetch;
  const settings = {
    danbooruRead: JSON.stringify({ sub: 'owner', username: 'fixture', apiKey: 'test-key-1234567890' }),
    danbooruUserId: '12345',
  };
  const requests = [];
  const image = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
  let challenged = false;
  globalThis.fetch = async (href, init) => {
    const url = new URL(href);
    if (url.hostname !== 'cdn.donmai.us') return Response.json([posts[0]]);
    requests.push({ href, headers: new Headers(init.headers), redirect: init.redirect, credentials: init.credentials });
    if (challenged) return new Response('blocked', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    return new Response(image, { headers: { 'Content-Type': 'image/jpeg' } });
  };
  try {
    const scanData = { mode: 'scan', url: 'https://danbooru.donmai.us/posts?tags=test_artist' };
    const collection = await (await request(scanData, settings)).json();
    const fileData = { mode: 'file', token: collection.items[0].token };
    const response = await request(fileData, settings);
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), image);
    assert.equal(requests[0].href, posts[0].file_url);
    assert.match(requests[0].headers.get('User-Agent'), /RHEA-Iris\/.+\(user #12345\)$/);
    assert.equal(requests[0].headers.get('Authorization'), null);
    assert.equal(requests[0].credentials, 'omit');
    assert.equal(requests[0].redirect, 'manual');
    assert.equal((await request(fileData, { ...settings, sub: 'someone-else' })).status, 403);
    assert.equal(requests.length, 1);
    challenged = true;
    const denied = await request(fileData, settings);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'danbooru_media_challenge');
    assert.equal(requests.length, 2);
  } finally { globalThis.fetch = old; }
});

test('Danbooru follows request posts after the last seen ID without changing archive pagination', async () => {
  const old = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async href => {
    const url = new URL(href);
    requests.push(url);
    if (url.searchParams.get('page') === 'a20') {
      return Response.json([{ ...makePost(22, 'g'), created_at: '2026-12-11T22:00:00Z' },
        { ...makePost(21, 'g'), is_deleted: true }, makePost(20, 'g')]);
    }
    return Response.json([makePost(20, 'g')]);
  };
  try {
    const source = 'https://danbooru.donmai.us/posts?tags=test_artist';
    const first = await (await scan({}, source)).json();
    assert.deepEqual(first.follow, { tag: 'test_artist', url: source, latestId: 20 });
    const newest = await (await scan({ after: first.follow.latestId }, source)).json();
    assert.equal(requests[1].searchParams.get('page'), 'a20');
    assert.equal(newest.follow.latestId, 22);
    assert.equal(newest.next, null);
    assert.deepEqual(newest.items.map(item => [item.postId, item.postedAt]), [[22, Date.parse('2026-12-11T22:00:00Z')]]);
    assert.equal(newest.items[0].token, undefined);
    assert.equal((await scan({ after: 20, before: 23 }, source)).status, 400);
    assert.equal((await scan({ after: 20 }, 'https://example.org/gallery')).status, 400);
    assert.equal(requests.length, 2);
  } finally { globalThis.fetch = old; }
});

test('a saved ZIP can finish after one hour only for the authenticated owner', async () => {
  const originalFetch = globalThis.fetch;
  const originalClock = Date.now;
  const start = Date.now();
  let mediaRequests = 0;
  globalThis.fetch = async href => {
    if (new URL(href).hostname !== 'cdn.donmai.us') return Response.json([posts[0]]);
    mediaRequests++;
    return new Response(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), { headers: { 'Content-Type': 'image/jpeg' } });
  };
  try {
    const body = await (await scan()).json();
    const token = body.items[0].token;
    const file = { mode: 'file', token };
    const check = { mode: 'archive-check', token };
    Date.now = () => start + 2 * 60 * 60 * 1000;
    assert.equal((await request(file)).status, 403);
    assert.equal((await request(check, { sub: 'another-owner' })).status, 403);
    assert.equal((await request({ ...file, resume: true }, { sub: 'another-owner' })).status, 403);
    assert.equal(mediaRequests, 0);
    assert.equal((await request(check)).status, 200);
    const resumed = await request({ ...file, resume: true });
    assert.equal(resumed.status, 200);
    await resumed.arrayBuffer();
    assert.equal(mediaRequests, 1);
    Date.now = () => start + 8 * 24 * 60 * 60 * 1000;
    assert.equal((await request(check)).status, 403);
    assert.equal((await request({ ...file, resume: true })).status, 403);
    assert.equal(mediaRequests, 1);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalClock;
  }
});
