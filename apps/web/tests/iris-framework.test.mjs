import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverPublic, inspectPage } from '../src/rhea/iris/discovery.mjs';
import { structuredEvidence, robotDirectives } from '../src/rhea/iris/strategies.mjs';
import { robotsRules } from '../src/rhea/iris/crawl-policy.mjs';
import { publicNetwork, webUrl } from '../src/rhea/iris/public-network.mjs';

const signal = () => new AbortController().signal;
const html = (headers = {}) => new Response('<main></main>', { headers: { 'Content-Type': 'text/html', ...headers } });
const robot = text => new Response(text, { headers: { 'Content-Type': 'text/plain' } });
const root = new URL('https://gallery.com/portfolio');
const picture = (file, page, rank = 4) => ({ rank, linked: null, item: { file, page, discovery: { strategy: 'embedded-json' } } });
const mockNetwork = read => ({ url: webUrl, read: async (url, ...args) => ({ url, response: await read(url, ...args) }) });

function simulatedTransport(handler) {
  const requests = [];
  const fetcher = async (href, init) => {
    const url = new URL(href);
    if (url.hostname === 'cloudflare-dns.com') {
      return Response.json({ Status: 0, Answer: url.searchParams.get('type') === '1' ? [{ type: 1, data: '93.184.215.14' }] : [] });
    }
    requests.push(url.href);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers['User-Agent'], 'RHEA-Iris/1.0');
    assert.equal(init.headers.Cookie, undefined);
    return handler(url, init);
  };
  return { network: publicNetwork('private.rhea.com', fetcher), requests };
}

// Synthetic creator-portfolio data, not extracted from Cara or any real artist.
const fixture = {
  props: { pageProps: { portfolio: { posts: [{
    title: 'Synthetic work', creator: { name: 'Fixture Artist' }, permalink: '/post/synthetic-1',
    media: [{ type: 'image', originalUrl: 'https://cdn.gallery.com/assets/opaque-key', url: 'https://cdn.gallery.com/thumb.jpg' },
      { mimeType: 'video/mp4', url: '/video.mp4' }],
    image: ['https://cdn.gallery.com/second.webp', 'images/relative.png'],
  }], profile: { avatar: 'https://cdn.gallery.com/avatar.jpg' }, recommendations: [{ image: '/unrelated.jpg' }],
  }, session: { image: 'https://secret.com/session.png' } } },
};

test('inert JSON discovers typed original, relative images, explicit publication, and attribution; not avatars, sessions or video', () => {
  const result = structuredEvidence(JSON.stringify(fixture), 'embedded-json');
  assert.deepEqual(result.images.map(item => item.value).sort(), [
    'https://cdn.gallery.com/assets/opaque-key', 'https://cdn.gallery.com/second.webp', 'images/relative.png',
  ].sort());
  assert.deepEqual(result.links, ['/post/synthetic-1']);
  assert.ok(result.images.every(item => item.credit === 'Fixture Artist' && item.title === 'Synthetic work' && item.strategy === 'embedded-json'));
  assert.equal(result.limited, false);
});

test('JSON-LD reads schema ImageObject and VisualArtwork without executing code or duplicate alternate URLs', () => {
  const value = { '@graph': [{ '@type': 'VisualArtwork', name: 'A work', url: '/work/1',
    author: { name: 'A creator' }, image: { '@type': 'ImageObject', contentUrl: '/original.png', url: '/small.png' } },
    { '@type': 'ImageObject', url: '/original.png' }] };
  const result = structuredEvidence(JSON.stringify(value));
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].value, '/original.png');
  assert.equal(result.images[0].credit, 'A creator');
  assert.deepEqual(result.links, ['/work/1']);
  assert.deepEqual(structuredEvidence('window.__STATE__ = {"image":"/x.jpg"}').images, []);
  assert.deepEqual(structuredEvidence(JSON.stringify({ text: 'https://example.com/img.jpg', image: 'javascript:alert(1)' })).images, []);
});

test('structured extraction caps large/deep arrays, byte budget, and handles adversarial field types', () => {
  assert.equal(structuredEvidence(' '.repeat(65537)).limited, true);
  const array = structuredEvidence(JSON.stringify({ images: Array.from({ length: 150 }, (_, i) => '/image-' + i + '.png') }));
  assert.equal(array.images.length, 120);
  assert.equal(array.limited, true);
  let value = { image: '/hidden.png' };
  for (let i = 0; i < 16; i++) value = { nested: value };
  const depth = structuredEvidence(JSON.stringify(value));
  assert.equal(depth.limited, true);
  assert.deepEqual(depth.images, []);
  assert.doesNotThrow(() => structuredEvidence('{"mimeType":{"toString":0},"contentUrl":{"toString":0}}'));
});

test('robots rules select crawler-specific group, use longest matching allow, support wildcard and terminal dollar', () => {
  const allowed = robotsRules('User-agent: *\nDisallow: /\n\nUser-agent: RHEA-Iris\nDisallow: /private\nAllow: /private/public\nDisallow: /*?token=*\nDisallow: /art$\n');
  for (const path of ['/public', '/private/public', '/art/1']) assert.equal(allowed(new URL(path, root)), true, path);
  for (const path of ['/private', '/%70rivate', '/art', '/gallery?token=abc']) assert.equal(allowed(new URL(path, root)), false, path);
  assert.equal(robotsRules('User-agent: *\nDisallow: /\nAllow: /')(root), true);
  assert.deepEqual(robotDirectives('nofollow, noimageindex'), { nofollow: true, noimageindex: true });
});

test('Cara URL policy-denial simulation: blocked before profile fetch; no real requests', async () => {
  const cara = new URL('https://cara.app/kanj1');
  const { network, requests } = simulatedTransport(url => {
    assert.equal(url.href, 'https://cara.app/robots.txt');
    // Hypothetical restrictive policy, NOT the real Cara robots.txt.
    return robot('User-agent: *\nDisallow: /kanj1');
  });
  await assert.rejects(discoverPublic(cara, null, network, signal()), { status: 403 });
  assert.deepEqual(requests, ['https://cara.app/robots.txt']);
});

test('authorized-simulation Cara URL: discover embedded portfolio, recurse into explicit post, preserve provenance; no real requests', async () => {
  const cara = new URL('https://cara.app/kanj1');
  const { network, requests } = simulatedTransport(url => {
    if (url.pathname === '/robots.txt') return robot('User-agent: *\nAllow: /');
    assert.ok(['/kanj1', '/post/synthetic-1'].includes(url.pathname));
    return html();
  });
  const parser = async (_blob, page) => {
    if (page.href === cara.href) {
      const evidence = structuredEvidence(JSON.stringify(fixture), 'embedded-json');
      return { pictures: evidence.images.map(item => picture(new URL(item.value, page).href, page.href)),
        links: [...evidence.links.map(link => new URL(link, page).href), 'https://external.com/post/1'] };
    }
    return { pictures: [picture('https://cdn.gallery.com/detail.png', page.href)], links: [cara.href] };
  };
  const result = await discoverPublic(cara, null, network, signal(), parser);
  assert.equal(result.items.length, 4);
  assert.equal(result.discovery.totalReads, 2);
  assert.equal(result.discovery.strategies['embedded-json'], 4);
  assert.ok(result.items.some(item => item.page.endsWith('/post/synthetic-1') && item.discovery.depth === 1));
  assert.equal(result.cursor, null);
  assert.deepEqual(requests, ['https://cara.app/robots.txt', cara.href, 'https://cara.app/post/synthetic-1']);
});

test('each general download and redirected CDN is checked against its own policy; no blocked image request', async () => {
  const { network, requests } = simulatedTransport(url => {
    if (url.hostname === 'gallery.com' && url.pathname === '/robots.txt') return new Response(null, { status: 404 });
    if (url.hostname === 'gallery.com') return new Response(null, { status: 302, headers: { Location: 'https://cdn.gallery.com/private/image.png' } });
    if (url.pathname === '/robots.txt') return robot('User-agent: *\nDisallow: /private');
    assert.fail('Blocked CDN path was requested');
  });
  await assert.rejects(network.read(new URL('https://gallery.com/file.png'), 'image/png', signal()), { status: 403 });
  assert.deepEqual(requests, ['https://gallery.com/robots.txt', 'https://gallery.com/file.png', 'https://cdn.gallery.com/robots.txt']);
});

test('robots unavailable or malformed fails closed; rate limiting propagates without fetching the gallery', async () => {
  for (const [response, status] of [[() => html(), 403], [() => robot('<html>error</html>'), 403],
    [() => new Response(null, { status: 503 }), 403], [() => new Response(null, { status: 429 }), 429]]) {
    const { network, requests } = simulatedTransport(url => { assert.equal(url.pathname, '/robots.txt'); return response(); });
    await assert.rejects(network.read(root, 'text/html', signal()), { status });
    assert.deepEqual(requests, ['https://gallery.com/robots.txt']);
  }
});

test('header policies suppress media and traversal; direct image is identified without HTML parsing', async () => {
  const blocked = await discoverPublic(root, null, mockNetwork(async () => html({ 'X-Robots-Tag': 'nofollow, noimageindex' })), signal(),
    async () => ({ pictures: [picture('https://cdn.gallery.com/image.png', root.href)], links: [root.origin + '/work/1'] }));
  assert.equal(blocked.items.length, 0);
  assert.equal(blocked.cursor, null);
  assert.equal(blocked.discovery.status, 'policy-restricted');
  const url = new URL('https://gallery.com/image');
  const direct = await discoverPublic(url, null, mockNetwork(async () => new Response(new Uint8Array([137,80,78,71]), { headers: { 'Content-Type': 'image/png' } })), signal());
  assert.equal(direct.items[0].discovery.strategy, 'direct-image');
  assert.equal(direct.items[0].page, url.href);
});

test('a single page with 450 candidates resumes at offsets without losing or duplicating any stable result', async () => {
  const network = mockNetwork(async () => html());
  const parse = async () => ({ pictures: Array.from({ length: 450 }, (_, i) => picture(root.origin + '/image-' + i + '.png', root.href)), links: [] });
  const first = await discoverPublic(root, null, network, signal(), parse);
  const second = await discoverPublic(root, first.cursor, network, signal(), parse);
  const third = await discoverPublic(root, second.cursor, network, signal(), parse);
  assert.deepEqual([first.items.length, second.items.length, third.items.length], [200, 200, 50]);
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map(item => item.file)).size, 450);
  assert.equal(third.cursor, null);
  assert.equal(third.discovery.totalReads, 3);
  assert.equal(first.cursor.queue[0][2], 200);
  assert.equal(second.cursor.queue[0][2], 400);
});

test('depth and total page budgets are enforced and reported', async () => {
  const network = mockNetwork(async () => html());
  const chain = await discoverPublic(new URL(root.origin + '/work/0'), null, network, signal(), async (_blob, page) => ({ pictures: [], links: [page.origin + '/work/' + (Number(page.pathname.split('/').at(-1)) + 1)] }));
  assert.equal(chain.discovery.totalReads, 4);
  assert.equal(chain.limited, true);
  assert.ok(chain.discovery.limitReasons.includes('depth'));
  const parse = async (_blob, page) => ({ pictures: [], links: page.href === root.href ? Array.from({ length: 60 }, (_, i) => root.origin + '/work/' + i) :
    (/^\/work\/\d+$/.test(page.pathname) && Number(page.pathname.split('/').at(-1)) < 12) ? [root.origin + '/works/' + page.pathname.split('/').at(-1)] : [] });
  let result = await discoverPublic(root, null, network, signal(), parse);
  assert.equal(result.discovery.totalReads, 8);
  let batches = 1;
  while (result.cursor && batches++ < 12) {
    assert.ok(new TextEncoder().encode(JSON.stringify(result.cursor)).length <= 3700);
    assert.ok(result.cursor.queue.length <= 60);
    result = await discoverPublic(root, result.cursor, network, signal(), parse);
  }
  assert.equal(result.discovery.totalReads, 64);
  assert.equal(result.cursor, null);
  assert.ok(result.discovery.limitReasons.includes('total-pages'));
});

test('HTTP 429 from a recursive page stops the batch without further traversal', async () => {
  const requests = [];
  const network = mockNetwork(async url => { requests.push(url.href); return url.href.endsWith('/work/1') ? new Response(null, { status: 429 }) : html(); });
  await assert.rejects(discoverPublic(root, null, network, signal(), async () => ({ pictures: [], links: [root.origin + '/work/1', root.origin + '/work/2'] })), { status: 429 });
  assert.deepEqual(requests, [root.href, root.origin + '/work/1']);
});

test('HTMLRewriter integration via event replay: DOM, srcset, inert JSON, explicit related links and robots directives', async () => {
  // This validates handler wiring, not Cloudflare's HTML parser. The actual
  // parser smoke below is skipped in plain Node when HTMLRewriter is absent.
  const previous = globalThis.HTMLRewriter;
  let suppress = false;
  class ReplayRewriter {
    handlers = new Map();
    on(selector, handler) { this.handlers.set(selector, handler); return this; }
    transform(response) {
      const event = (selector, attrs, text) => {
        const handler = this.handlers.get(selector);
        assert.ok(handler, selector);
        handler.element?.({ getAttribute: name => attrs[name] ?? null, onEndTag() {} });
        if (text) {
          handler.text({ text: text.slice(0, 13), lastInTextNode: false });
          handler.text({ text: text.slice(13), lastInTextNode: true });
        }
      };
      event('main img, article img, [role="main"] img, figure img', { 'data-src': '/avatar.png', src: '/work.png', alt: 'A work' });
      event('main picture source[srcset], article picture source[srcset], figure picture source[srcset], [role="main"] picture source[srcset]', { srcset: '/small.png 300w, /large.png 1200w' });
      event('main img, article img, [role="main"] img, figure img', { src: 'https://cdn.gallery.com/assets/opaque-key' });
      event('script[type="application/ld+json"], script[type="application/json"]', { type: 'application/json' }, JSON.stringify(fixture));
      event('main a[href], article a[href], [role="main"] a[href]', { href: '/post/1' });
      event('main a[href], article a[href], [role="main"] a[href]', { href: '/otherprofile' });
      event('main a[href], article a[href], [role="main"] a[href]', { href: '/work/2', rel: 'nofollow' });
      if (suppress) event('meta[name="robots"], meta[name="rhea-iris"]', { content: 'noimageindex, nofollow' });
      return response;
    }
  }
  globalThis.HTMLRewriter = ReplayRewriter;
  try {
    const result = await inspectPage(new Blob(['synthetic']), root, { url: webUrl });
    const files = result.pictures.map(p => p.item.file);
    assert.ok(files.includes(root.origin + '/work.png'));
    assert.ok(files.includes(root.origin + '/large.png'));
    assert.ok(files.includes('https://cdn.gallery.com/assets/opaque-key'));
    assert.equal(result.pictures.find(p => p.item.file === 'https://cdn.gallery.com/assets/opaque-key').item.credit, 'Fixture Artist');
    assert.ok(!files.some(file => file.includes('avatar')));
    assert.deepEqual(result.links, [root.origin + '/post/synthetic-1', root.origin + '/post/1']);
    suppress = true;
    const denied = await inspectPage(new Blob(['synthetic']), root, { url: webUrl });
    assert.deepEqual(denied.pictures, []);
    assert.deepEqual(denied.links, []);
  } finally {
    if (previous === undefined) delete globalThis.HTMLRewriter;
    else globalThis.HTMLRewriter = previous;
  }
});

test('native HTMLRewriter smoke on real synthetic HTML', { skip: typeof globalThis.HTMLRewriter !== 'function' }, async () => {
  const markup = '<main><a href="/post/1"><img src="/work.png" alt="Work"></a>' +
    '<picture><source srcset="/small.png 300w, /large.png 1200w"><img src="/small.png"></picture>' +
    '<script type="application/json">' + JSON.stringify(fixture) + '</script></main>';
  const result = await inspectPage(new Blob([markup]), root, { url: webUrl });
  assert.ok(result.pictures.some(p => p.item.file === root.origin + '/work.png'));
  assert.ok(result.pictures.some(p => p.item.file === root.origin + '/large.png'));
  assert.ok(result.pictures.some(p => p.item.file === 'https://cdn.gallery.com/assets/opaque-key'));
  assert.ok(result.links.includes(root.origin + '/post/1'));
});

test('srcset keeps commas inside image CDN URLs and picks the widest whole candidate', async () => {
  const previous = globalThis.HTMLRewriter;
  class ReplayRewriter {
    handlers = new Map();
    on(selector, handler) { this.handlers.set(selector, handler); return this; }
    transform(response) {
      const event = (selector, attrs) => this.handlers.get(selector).element({ getAttribute: name => attrs[name] ?? null, onEndTag() {} });
      event('main img, article img, [role="main"] img, figure img', { alt: 'Transformed work', src: '/placeholder-thumb.png',
        srcset: 'https://cdn.gallery.com/image/upload/w_400,h_300,c_fill/work.jpg 400w, https://cdn.gallery.com/image/upload/w_1600,h_1200,c_fill/work.jpg 1600w' });
      event('main picture source[srcset], article picture source[srcset], figure picture source[srcset], [role="main"] picture source[srcset]',
        { srcset: 'https://cdn.gallery.com/f_auto,q_80/other.webp 1x,https://cdn.gallery.com/f_auto,q_90/other@2x.webp 2x' });
      event('main img, article img, [role="main"] img, figure img', { alt: 'Plain', srcset: '/plain-small.png, /plain-large.png 2x' });
      return response;
    }
  }
  globalThis.HTMLRewriter = ReplayRewriter;
  try {
    const result = await inspectPage(new Blob(['synthetic']), root, { url: webUrl });
    assert.deepEqual(result.pictures.map(p => p.item.file).sort(), [
      'https://cdn.gallery.com/f_auto,q_90/other@2x.webp',
      'https://cdn.gallery.com/image/upload/w_1600,h_1200,c_fill/work.jpg',
      root.origin + '/plain-large.png',
    ]);
  } finally {
    if (previous === undefined) delete globalThis.HTMLRewriter;
    else globalThis.HTMLRewriter = previous;
  }
});
