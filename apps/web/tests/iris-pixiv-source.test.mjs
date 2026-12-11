import assert from 'node:assert/strict';
import { test } from 'node:test';
import { irisRequest } from '../src/rhea/iris/server.mjs';

const secret = 'k'.repeat(40);
const workUrl = 'https://www.pixiv.net/en/artworks/123';
const file = (work, page) => 'https://i.pximg.net/img-original/img/2025/03/01/00/00/00/' + work + '_p' + page + '.jpg';
const urls = (work, page) => ({ original: file(work, page) });
const work = (id, extras = {}) => ({ id, userId: '42', userName: '画家', title: 'Public artwork', xRestrict: 0,
  aiType: 1, pageCount: 1, illustType: 0, urls: urls(id, 0), ...extras });
const response = body => Response.json({ error: false, body });
const call = (data, sub = 'owner') => irisRequest(new Request('https://rhea.example/api/rhea/iris', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rhea.example' },
  body: JSON.stringify(data),
}), { sub, secret });

test('Pixiv reads adult and AI flags before fetching original pages and binds originals to the work and account', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (href, init) => {
    const url = new URL(href);
    calls.push(url.pathname);
    const headers = new Headers(init.headers);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    assert.equal(headers.get('Referer'), 'https://www.pixiv.net/artworks/123');
    if (url.pathname === '/ajax/illust/123') return response(work('123', { xRestrict: 2, aiType: 2, pageCount: 3 }));
    if (url.pathname === '/ajax/illust/123/pages') return response([
      { urls: urls('123', 0) }, { urls: urls('123', 1) }, { urls: urls('124', 2) },
    ]);
    assert.equal(url.href, file('123', 0));
    const bytes = Uint8Array.from([255, 216, 255, 0, 0, 0, 0]);
    return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });
  };
  try {
    const hidden = await (await call({ mode: 'scan', url: workUrl, hideAdult: false, hideAi: true })).json();
    assert.deepEqual(hidden.items, []);
    assert.equal(hidden.filtered, 3);
    assert.deepEqual(calls, ['/ajax/illust/123']);
    assert.deepEqual((await (await call({ mode: 'scan', url: workUrl })).json()).items, []);
    const listed = await (await call({ mode: 'scan', url: workUrl, hideAdult: false })).json();
    assert.equal(listed.items.length, 2);
    assert.equal(listed.skipped, 1);
    assert.equal(listed.items[0].adult, true);
    assert.equal(listed.items[0].ai, true);
    assert.deepEqual(listed.items[0].artists, [{ name: '画家', id: '42' }]);
    const token = listed.items[0].token;
    assert.equal((await call({ mode: 'file', token }, 'other-user')).status, 403);
    assert.equal((await call({ mode: 'file', token })).status, 200);
    const repeat = await (await call({ mode: 'scan', url: workUrl, hideAdult: false })).json();
    assert.equal(repeat.items[0].historyKey, listed.items[0].historyKey);
    const other = await (await call({ mode: 'scan', url: workUrl, hideAdult: false }, 'other-user')).json();
    assert.notEqual(other.items[0].historyKey, listed.items[0].historyKey);
  } finally { globalThis.fetch = original; }
});

test('Pixiv profile pagination keeps the last unprocessed artwork and rejects a foreign cursor', async () => {
  const original = globalThis.fetch;
  const artworks = ['103', '99', '101', '102', '104', '98'];
  globalThis.fetch = async href => {
    const url = new URL(href);
    if (url.pathname === '/ajax/user/42/profile/all') {
      return response({ illusts: Object.fromEntries(artworks.map(id => [id, null])), manga: { 104: null } });
    }
    const id = url.pathname.split('/').at(-1);
    return response(work(id, { aiType: id === '102' ? 2 : 1 }));
  };
  try {
    const request = { mode: 'scan', url: 'https://www.pixiv.net/users/42/artworks', hideAi: true };
    const first = await (await call(request)).json();
    assert.deepEqual(first.items.map(item => item.name), ['104_p0.jpg', '103_p0.jpg', '101_p0.jpg', '99_p0.jpg']);
    assert.ok(first.next);
    assert.equal((await call({ ...request, before: first.next }, 'other-user')).status, 403);
    assert.equal((await call({ ...request, before: first.next, hideAi: false })).status, 403);
    const second = await (await call({ ...request, before: first.next })).json();
    assert.deepEqual(second.items.map(item => item.name), ['98_p0.jpg']);
    assert.equal(second.next, null);
  } finally { globalThis.fetch = original; }
});
