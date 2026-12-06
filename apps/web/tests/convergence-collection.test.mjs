import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionRequest } from '../convergence/collection.mjs';
import { collectionFixture } from '../convergence/testing/collection-fixture.mjs';
import { scopeKey } from '../convergence/importer.mjs';
import { onRequest } from '../functions/api/rhea/published-collection.js';

const url = 'https://isolated.example/api/rhea/published-collection';
async function request(fixture, query = {}, overrides = {}) {
  fixture.beginInvocation();
  const response = await collectionRequest(new Request(url + '?' + new URLSearchParams(query)), { ...fixture, ...overrides });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

test('filtering considers only authorized origins and keeps releases and logical uncertainty', async () => {
  const fixture = await collectionFixture();
  const regular = await request(fixture, { q: 'The Lantern Station', category: 'series', letter: 'A' });
  assert.equal(regular.status, 200);
  assert.equal(regular.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(regular.body.sources.map(source => source.origin), ['primary', 'backup']);
  assert.deepEqual([...new Set(regular.body.items.map(item => item.release))], ['Archive release', 'Restored release', 'Unnumbered release']);
  assert.equal(regular.body.items.filter(item => item.recent).length, 1);
  assert.equal(regular.body.items.find(item => item.filename.includes('revised')).recent, false);
  assert.equal(regular.body.items.find(item => item.filename.includes('Unknown')).season, null);
  assert.equal(regular.body.items.filter(item => item.origin === 'backup').length, 1);
  assert.match(regular.body.items[0].telegram, /^https:\/\/t.me\/c\/900000001\/101\/1001$/);
  const hidden = await request(fixture, { q: 'Unauthorized Terracotta' });
  assert.deepEqual(hidden.body.items, []);
  assert.doesNotMatch(JSON.stringify(hidden.body), /Terracotta|900000003|Hidden suggestion|"optional"/);
  const numeric = await request(fixture, { letter: '#' });
  assert.deepEqual(numeric.body.items.map(item => item.title), ['7 Stars']);
  const ambiguous = await request(fixture, { identity: 'ambiguous' });
  assert.equal(new Set(ambiguous.body.items.map(item => item.workKey)).size, 2);
});

test('global continuation is pinned to query, identity, approval, membership and immutable generation', async () => {
  const fixture = await collectionFixture({ scale: 80 });
  const first = await request(fixture);
  assert.equal(first.body.items.length, 24);
  assert.ok(first.body.next);
  const second = await request(fixture, { cursor: first.body.next });
  assert.equal(second.status, 200);
  assert.ok(second.body.items.every(item => !first.body.items.some(old => old.key === item.key)));
  const all = [...first.body.items, ...second.body.items];
  let next = second.body.next;
  for (let pages = 2; next && pages < 10; pages++) {
    const page = await request(fixture, { cursor: next });
    assert.equal(page.status, 200);
    all.push(...page.body.items);
    next = page.body.next;
  }
  assert.equal(next, null);
  assert.equal(all.length, 92);
  assert.equal(new Set(all.map(item => item.key)).size, all.length);
  assert.equal((await request(fixture, { cursor: first.body.next, origin: 'backup' })).status, 409);
  assert.equal((await request(fixture, { cursor: first.body.next + 'x' })).status, 409);
  assert.equal((await request(fixture, { cursor: first.body.next }, { actor: 'different-owner' })).status, 403);
  const denied = scopeKey(fixture.scopes[1]);
  fixture.access.delete(denied);
  const revoked = await request(fixture, { cursor: first.body.next });
  assert.equal(revoked.status, 409);
  assert.deepEqual(Object.keys(revoked.body), ['contract', 'state']);
  fixture.access.add(denied);
  fixture.sqlite.prepare('UPDATE approved_scope SET revoked_at=1 WHERE scope_key=?').run(denied);
  assert.equal((await request(fixture, { cursor: first.body.next })).status, 409);
  fixture.sqlite.prepare('UPDATE approved_scope SET revoked_at=NULL WHERE scope_key=?').run(denied);
  fixture.sqlite.prepare('UPDATE scope SET published_seq=0 WHERE scope_key=?').run(scopeKey(fixture.scopes[0]));
  assert.equal((await request(fixture, { cursor: first.body.next })).status, 409);
});

test('a permission change or a transient failure during a load returns no catalog data', async () => {
  const fixture = await collectionFixture();
  let checks = 0;
  const response = await request(fixture, {}, { membership: async scope => {
    if (scope.origin === 'optional') return false;
    checks++;
    return checks < 3 || scope.origin === 'primary';
  } });
  assert.equal(response.status, 409);
  assert.deepEqual(Object.keys(response.body), ['contract', 'state']);
  const unavailable = await request(fixture, {}, { membership: async () => { throw Error('synthetic transport error'); } });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(Object.keys(unavailable.body), ['contract', 'state']);
  const denied = await request(fixture, {}, { membership: async () => false });
  assert.equal(denied.status, 403);
  assert.deepEqual(Object.keys(denied.body), ['contract', 'state']);
});

test('an indexed empty catalog, missing publication and incompatible schema have distinct states', async () => {
  const fixture = await collectionFixture({ empty: true });
  const empty = await request(fixture);
  assert.equal(empty.body.state, 'ok');
  assert.deepEqual(empty.body.items, []);
  fixture.sqlite.exec('UPDATE scope SET published_run=NULL');
  assert.equal((await request(fixture)).body.state, 'not_indexed');
  const unavailable = await collectionFixture({ unavailable: true });
  assert.equal((await request(unavailable)).body.state, 'source_unavailable');
});

test('the host route requires isolated configuration, the verified owner and same-origin GET', async () => {
  const env = { RHEA_PUBLIC_ORIGIN: 'https://isolated.example', RHEA_PUBLISHED_COLLECTION_OWNER: 'owner' };
  const user = { cloudflareAccess: { JWT: { payload: { sub: 'owner' } } } };
  let calls = 0;
  const binding = { async fetch(request) {
    calls++;
    assert.equal(request.headers.get('X-Rhea-Collection-Actor'), 'owner');
    return Response.json({ state: 'ok' });
  } };
  const headers = { 'Sec-Fetch-Site': 'same-origin', 'X-Rhea-Collection-Actor': 'forged' };
  const valid = new Request(url, { headers });
  assert.equal((await onRequest({ request: valid, data: user, env })).status, 404);
  const enabled = { ...env, RHEA_PUBLISHED_COLLECTION_MODE: 'isolated', RHEA_PUBLISHED_COLLECTION: binding };
  assert.equal((await onRequest({ request: valid, data: {}, env: enabled })).status, 403);
  assert.equal((await onRequest({ request: new Request(url, { headers: { Origin: 'https://other.example' } }), data: user, env: enabled })).status, 403);
  assert.equal((await onRequest({ request: new Request(url, { headers, method: 'POST' }), data: user, env: enabled })).status, 405);
  assert.equal((await onRequest({ request: valid, data: user, env: enabled })).status, 200);
  assert.equal(calls, 1);
});

test('operations expose sanitized, authorized information then recheck membership', async () => {
  const fixture = await collectionFixture();
  const source = fixture.scopes[0];
  fixture.sqlite.prepare(`INSERT INTO ingestion_job(job_id,scope_key,operation_id,evidence_run,generation,head,
    pages,count,state,version,created_at,updated_at,next_run_at) VALUES(?,?,'fixture','fixture',1,'',3,20,'reconciling',4,1,2,3)`)
    .run('job-visible', scopeKey(source));
  const result = await request(fixture, {}, {
    summarizeJob: async () => ({ scope: source, state: 'reconciling', evidence: 'full', version: 4,
      pages: { staged: 2 }, records: { staged: 12, expected: 20 }, reason: 'a private raw connector error' }),
    readerStatus: async () => [{ scope: source, sync: { state: 'waiting_telegram', pages: 2 } },
      { scope: fixture.scopes[2], sync: { state: 'running', pages: 20 } }],
  });
  assert.deepEqual(result.body.operations.map(item => item.type), ['registry', 'incremental']);
  assert.doesNotMatch(JSON.stringify(result.body.operations), /private raw|job-visible|optional|900000003/);
});
