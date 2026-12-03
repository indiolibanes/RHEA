import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverPublic } from '../src/rhea/iris/discovery.mjs';
import { publicNetwork } from '../src/rhea/iris/public-network.mjs';

const requestSignal = () => new AbortController().signal;
const publicAddress = { type: 1, data: '93.184.215.14' };
const dnsAnswer = (type, answer = publicAddress) => Response.json({ Status: 0, Answer: type === '1' ? [answer] : [] });

test('public fetch rejects non-public addresses, mixed DNS results, and unsafe redirects', async () => {
  const requested = [];
  const fetcher = async (href, init) => {
    const url = new URL(href);
    requested.push(url);
    if (url.hostname === 'cloudflare-dns.com') {
      const name = url.searchParams.get('name');
      const type = url.searchParams.get('type');
      if (name === 'private.gallery.com' && type === '28') {
        return Response.json({ Status: 0, Answer: [{ type: 28, data: 'fd00::1234' }] });
      }
      return dnsAnswer(type);
    }
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(Object.keys(init.headers), ['Accept', 'User-Agent']);
    if (url.pathname === '/robots.txt') return new Response(null, { status: 404 });
    return new Response(null, { status: 302, headers: { Location: 'https://metadata.internal/resource' } });
  };
  const transport = publicNetwork('private.rhea.com', fetcher, 'organization.com');
  for (const address of ['https://127.1/', 'https://[::ffff:127.0.0.1]/', 'https://localhost./',
    'https://rhea.com.local/', 'https://private.rhea.com/', 'https://files.organization.com/', 'https://a.com:444/']) {
    assert.equal(transport.url(address), null);
  }
  const privatePage = new URL('https://private.gallery.com/art');
  await assert.rejects(transport.read(privatePage, 'text/html', requestSignal()), { status: 422 });
  assert.ok(!requested.some(url => url.hostname === privatePage.hostname));
  await assert.rejects(transport.read(new URL('https://public.gallery.com/work'), 'text/html', requestSignal()), { status: 422 });
  assert.ok(!requested.some(url => url.hostname === 'metadata.internal'));
});

test('traversal follows related pages once and resumes from its remaining frontier', async () => {
  const root = new URL('https://gallery.com/portfolio');
  const external = new URL('https://other.com/post/1');
  const pages = Array.from({ length: 10 }, (_, index) => root.origin + '/post/' + index);
  const reads = [];
  const network = {
    url: (href, base) => new URL(href, base),
    async read(url) {
      reads.push(url.href);
      return { url, response: new Response('<main></main>', { headers: { 'Content-Type': 'text/html' } }) };
    },
  };
  const parse = async (_html, page) => {
    if (page.href === root.href) return { links: [...pages, external.href], pictures: [] };
    return {
      links: [root.href, pages[0], root.origin + '/post/11'],
      pictures: [{ rank: 4, linked: null, item: { file: 'https://cdn.gallery.com' + page.pathname + '.png', page: page.href } }],
    };
  };
  const first = await discoverPublic(root, null, network, requestSignal(), parse);
  const second = await discoverPublic(root, first.cursor, network, requestSignal(), parse);
  assert.equal(first.items.length, 7);
  assert.equal(second.items.length, 4);
  assert.equal(second.cursor, null);
  assert.equal(new Set(reads).size, 12);
  assert.equal(reads.length, 12);
  assert.ok(!reads.includes(external.href));
});
