import assert from 'node:assert/strict';
import test from 'node:test';
import { operationsPage } from '../functions/api/rhea/operations.js';

const id = '35344850-3595-45fd-ba32-cf142dc5ab1e';
const runId = 'cf074478-b977-48f8-bea0-842c3087a1bd';
const origin = 'https://example.test';
const env = { RHEA_TELEGRAM_MTPROTO_ORIGIN: 'https://reader.test', RHEA_TELEGRAM_MTPROTO_KEY: 'a'.repeat(43),
  RHEA_TELEGRAM_CF_CLIENT_ID: 'synthetic-id', RHEA_TELEGRAM_CF_CLIENT_SECRET: 'synthetic-secret' };
const operation = { id, runId, module: 'telegram', kind: 'inventory', origin: 'primary', state: 'completed',
  coverage: 'verified', processed: 1, pages: 1, createdAt: 1, updatedAt: 2, version: 4, actions: ['retry', 'dismiss'],
  cursor: 'secret', owner: 'private', scopeId: 'private' };
const data = { cloudflareAccess: { JWT: { payload: { sub: 'synthetic-owner' } } } };

test('Pages rejects unauthenticated, cross-origin and invalid inventory requests before proxying', async () => {
  const never = () => assert.fail('Unexpected reader request.');
  const url = origin + '/api/rhea/operations';
  const request = query => new Request(url + query, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal((await operationsPage({ request: request(''), data: {}, env }, never)).status, 403);
  assert.equal((await operationsPage({ request: new Request(url, { headers: { Origin: 'https://other.test' } }), data, env }, never)).status, 403);
  assert.equal((await operationsPage({ request: request('?module=telegram&module=telegram'), data, env }, never)).status, 400);
  assert.equal((await operationsPage({ request: request('?offset=97'), data, env }, never)).status, 400);
});

test('Pages forwards the verified owner subject and redacts list and checkpoint internals', async () => {
  const request = new Request(origin + '/api/rhea/operations?id=' + id + '&page=0&runId=' + runId,
    { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  const reply = await operationsPage({ request, data, env }, async (url, init) => {
    assert.equal(new URL(url).pathname, '/v1/operations');
    assert.equal(init.headers['X-Rhea-Access-Subject'], 'synthetic-owner');
    assert.equal(init.redirect, 'manual');
    return Response.json({ operation, page: { state: 'forum_topics',
      forum: { channelId: '123', next: 'a.' + 'a'.repeat(43), topics: [{ id: 4, title: 'Fixture', token: 'private' }] } } });
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('Cache-Control'), 'no-store');
  const result = await reply.json();
  assert.equal(result.operation.owner, undefined);
  assert.equal(result.operation.cursor, undefined);
  assert.equal(result.page.forum.topics[0].token, undefined);
  assert.equal(result.page.forum.next, null);
});

test('Pages sends cancellation only to the verified owner endpoint and preserves denial', async () => {
  const input = { action: 'cancel', id, runId };
  const request = new Request(origin + '/api/rhea/operations', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const result = await operationsPage({ request, data, env }, async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), input);
    return Response.json({ error: 'not_allowed', details: 'private' }, { status: 403 });
  });
  assert.equal(result.status, 403);
  assert.deepEqual(await result.json(), { error: 'not_allowed' });
});

test('Pages ignores browser identity headers, refuses manipulated input and never trusts an odd upstream reply', async () => {
  const url = origin + '/api/rhea/operations';
  const never = () => assert.fail('Unexpected reader request.');
  const get = (query, headers = {}) => new Request(url + query, { headers: { 'Sec-Fetch-Site': 'same-origin', ...headers } });
  const post = (body, headers = { Origin: origin }) => new Request(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  // A forged subject header is never forwarded: the verified Access subject is.
  const forged = await operationsPage({ request: get('?id=' + id, { 'X-Rhea-Access-Subject': 'attacker', 'CF-Access-Authenticated-User-Email': 'x@y' }), data, env },
    async (_url, init) => {
      assert.equal(init.headers['X-Rhea-Access-Subject'], 'synthetic-owner');
      return Response.json({ operation });
    });
  assert.equal(forged.status, 200);
  // Cross-site POST without Origin, manipulated IDs, extra fields and oversized bodies stop before the reader.
  for (const request of [
    post({ action: 'cancel', id, runId }, { 'Sec-Fetch-Site': 'cross-site' }),
    post({ action: 'cancel', id, runId }, {}),
    post({ action: 'cancel', id: '../../session', runId }),
    post({ action: 'cancel', id, runId, owner: 'other' }),
    post({ action: 'start', key: id, origin: 'hosting' }),
    post('{"action":"start","key":"' + id + '","origin":"primary","pad":"' + 'x'.repeat(2048) + '"}'),
    get('?id=' + encodeURIComponent('../' + id)),
    get('?id=' + id + '&page=0'),
    get('?state=deleted'),
  ]) {
    assert.ok([400, 403].includes((await operationsPage({ request, data, env }, never)).status));
  }
  // Upstream redirects, a different operation or an unexpected status are reported as unavailable.
  for (const upstream of [
    () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test' } }),
    () => Response.json({ operation: { ...operation, id: runId } }),
    () => Response.json({ operation }, { status: 202 }),
    () => Response.json({ error: 'debug', stack: 'private' }, { status: 500 }),
  ]) {
    const reply = await operationsPage({ request: get('?id=' + id), data, env }, async () => upstream());
    assert.equal(reply.status, 503);
    assert.deepEqual(await reply.json(), { error: 'unavailable' });
  }
});

test('only the legacy reader envelope disables the center on an unfiltered list', async () => {
  const request = new Request(origin + '/api/rhea/operations', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  const probe = body => operationsPage({ request, data, env }, async () => Response.json(body, { status: 400 }));
  assert.equal((await probe({ state: 'invalid_request' })).status, 501);
  assert.deepEqual(await (await probe({ error: 'invalid_request' })).json(), { error: 'invalid_request' });
});

test('Pages forwards a storage view pin and passes only validated storage status', async () => {
  const url = origin + '/api/rhea/operations';
  const never = () => assert.fail('Unexpected reader request.');
  const get = query => new Request(url + query, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  // A view pins a page request only, and must look like a generation pair.
  for (const query of ['?id=' + id + '&view=b1c2', '?id=' + id + '&page=0&runId=' + runId + '&view=../x',
    '?id=' + id + '&page=0&runId=' + runId + '&view=', '?id=' + id + '&page=0&runId=' + runId + '&view=b0']) {
    assert.equal((await operationsPage({ request: get(query), data, env }, never)).status, 400, query);
  }
  const pinned = '?id=' + id + '&page=0&runId=' + runId + '&view=b1c2';
  const reply = await operationsPage({ request: get(pinned), data, env }, async target => {
    assert.equal(new URL(target).search, pinned);
    return Response.json({ operation: { ...operation, view: 'b1c2',
      storage: { status: 'integrity_failed', format: 2, baseline: 1, candidate: 2, confirmed: true, path: '/private' } },
    page: { state: 'forum_topics', forum: { channelId: '123', next: null, topics: [] } } });
  });
  assert.equal(reply.status, 200);
  const { operation: result } = await reply.json();
  assert.equal(result.view, 'b1c2');
  assert.deepEqual(result.storage, { status: 'integrity_failed', format: 2, baseline: 1, confirmed: true, candidate: 2 });
  const conflict = await operationsPage({ request: get(pinned), data, env }, async () => Response.json({ error: 'conflict' }, { status: 409 }));
  assert.equal(conflict.status, 409);
  const odd = await operationsPage({ request: get('?id=' + id), data, env }, async () => Response.json({ operation: { ...operation,
    view: 'x', storage: { status: 'deleted', format: 3 } } }));
  const filtered = (await odd.json()).operation;
  assert.equal(filtered.view, undefined);
  assert.equal(filtered.storage, undefined);
});
