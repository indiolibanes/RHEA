import assert from 'node:assert/strict';
import { test } from 'node:test';
import { irisRequest } from '../src/rhea/iris/server.mjs';

const secret = 'k'.repeat(40);
const cdn = 'https://images.squarespace-cdn.com/content/v1/62e72fae5e757b324a5d1805/';
const files = ['1/a/work-one.jpg', '2/b/work-two.png'].map(path => cdn + path);

function scan(url) {
  return irisRequest(new Request('https://rhea.example/api/rhea/iris', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rhea.example' },
    body: JSON.stringify({ mode: 'scan', url }),
  }), { sub: 'owner', secret });
}

async function withGallery(run) {
  const { fetch: realFetch, HTMLRewriter: realRewriter } = globalThis;
  const requests = [];
  globalThis.fetch = async href => {
    requests.push(String(href));
    return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
  };
  globalThis.HTMLRewriter = class {
    handlers = new Map();
    on(selector, handler) { this.handlers.set(selector, handler); return this; }
    transform(response) {
      for (const [selector, handler] of this.handlers) {
        assert.equal(selector, 'img[data-image]');
        for (const file of files) handler.element({ getAttribute: name => ({ 'data-image': file, alt: 'Work' })[name] ?? null });
      }
      return response;
    }
  };
  try { await run(requests); }
  finally {
    globalThis.fetch = realFetch;
    if (realRewriter === undefined) delete globalThis.HTMLRewriter; else globalThis.HTMLRewriter = realRewriter;
  }
}

for (const url of [
  'https://www.ddengart.com/illustration',
  'https://ddengart.com/illustration',
  'https://ddengart.com/illustration/?utm_source=share',
]) {
  test('the Daniel Deng gallery is read by its own light scanner: ' + url, async () => {
    await withGallery(async requests => {
      const response = await scan(url);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.label, 'Daniel Deng');
      assert.ok(body.hints.includes('Dungeon Meshi') && body.hints.includes('Galbrena'));
      assert.equal(body.items.length, 2);
      assert.ok(body.items.every(item => item.token && item.credit === 'Daniel Deng'));
      // One page read, on the canonical host: no general crawl, robots.txt or DNS lookups.
      assert.deepEqual(requests, ['https://www.ddengart.com/illustration']);
    });
  });
}

test('other paths on the same domain are not treated as the gallery', async () => {
  await withGallery(async requests => {
    const response = await scan('https://ddengart.com/about');
    assert.notDeepEqual(requests, ['https://www.ddengart.com/illustration']);
    assert.notEqual((await response.json()).label, 'Daniel Deng');
  });
});

test('name lookups reach Danbooru with a User-Agent, which it requires', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), agent: new Headers(init?.headers).get('User-Agent') });
    return Response.json(String(url).includes('tags.json') ? [{ name: 'marcille_donato', category: 4, post_count: 10 }]
      : [{ title: 'marcille_donato', other_names: ['マルシル'] }]);
  };
  try {
    const response = await irisRequest(new Request('https://rhea.example/api/rhea/iris', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://rhea.example' },
      body: JSON.stringify({ mode: 'names', term: 'Marcille' }),
    }), { sub: 'owner', secret });
    const body = await response.json();
    assert.deepEqual(body.matches[0].aliases, ['Marcille Donato', 'マルシル']);
    assert.ok(seen.length >= 2 && seen.every(call => /^RHEA-Iris\//.test(call.agent ?? '')));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Drive catalog thumbnails are searched without a gallery token; a bad token is still refused', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
  const post = headers => irisRequest(new Request('https://rhea.example/api/rhea/iris', {
    method: 'POST', headers: { 'Content-Type': 'image/jpeg', Origin: 'https://rhea.example', ...headers }, body: jpeg,
  }), { sub: 'owner', secret });
  try {
    const free = await post({});
    assert.equal(free.status, 200);
    assert.ok('match' in await free.json());
    assert.equal((await post({ 'X-Iris-Token': 'forged' })).status, 403);
  } finally {
    globalThis.fetch = realFetch;
  }
});
