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
