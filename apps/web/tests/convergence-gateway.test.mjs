// Secure Evidence Gateway (reader side) and its remote adapter (Cloudflare side), connected in-process over a
// fake transport. Synthetic data only; no network.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { collectionImporter } from '../convergence/importer.mjs';
import { evidenceGatewayClient, GatewayError } from '../convergence/gateway-client.mjs';
import { scopePage } from '../convergence/view.mjs';
import { localD1 } from '../convergence/testing/local-d1.mjs';
import { evidenceGateway, evidenceGatewayConfig, sign, signedString } from '../telegram-mtproto/evidence-gateway.mjs';
import { inventoryOperations } from '../telegram-mtproto/inventory-operations.mjs';

const key = 'K'.repeat(43);
const origin = 'https://reader.example';
const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);
const migrations = join(import.meta.dirname, '..', 'convergence', 'migrations');

async function setup(t, { scopes = ['publications:primary:41:7'], posts = 130 } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'rhea-gateway-'));
  const sizes = { 7: posts, 8: 20 };
  const reader = inventoryOperations({ file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 3), actor: 'owner-sub',
    ownerId: '990', forum: { channelId: '41' } }, async (_operation, input) => {
    const total = sizes[input.topicId];
    const offset = input.cursor ? Number(/^o(\d+)\./.exec(input.cursor)[1]) : 0;
    const top = total - offset;
    const ids = Array.from({ length: Math.max(0, Math.min(60, top)) }, (_, i) => top - i);
    return { state: 'forum_page', forum: { channelId: '41', topicId: input.topicId, next: offset + ids.length < total ? cursorAt(offset + ids.length) : null,
      posts: ids.map(id => ({ id: 1000 + id, kind: 'document', filename: 'Synthetic ' + id + '.mkv', sizeBytes: id })) } };
  }, { minDelay: 0 });
  t.after(async () => { await reader.stop(); await rm(folder, { recursive: true, force: true }); });
  const call = async (query, body) => {
    const url = new URL('http://reader.test/v1/operations');
    if (query) url.search = new URLSearchParams(query);
    return (await reader.handle(new Request(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) } : undefined), url)).json();
  };
  const run = async topicId => {
    const { operation } = await call(null, { action: 'start', origin: 'primary', topicId, key: crypto.randomUUID() });
    for (;;) {
      const row = (await call({ id: operation.id })).operation;
      if (['completed', 'partial', 'failed'].includes(row.state)) return row;
      await delay(5);
    }
  };
  const access = { state: 'connected', calls: 0 };
  const logs = [];
  let clock = Date.now() - 61_000;
  const gatewayFor = config => evidenceGateway({ config, maintenance: reader.maintenance, now: () => clock,
    checkAccess: async () => { access.calls++; if (access.state === 'throw') throw new Error('down'); return access.state; },
    log: entry => logs.push(entry) });
  const state = { gateway: gatewayFor(evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: key, RHEA_EVIDENCE_SCOPES: scopes.join(',') },
    { connectorKey: 'C'.repeat(43), forum: { channelId: '41' } })), requests: [] };
  clock += 61_000;
  // The transport: a fetcher that hands the request to the gateway, as Cloudflare Access would after its check.
  const fetcher = async (target, init) => {
    const url = new URL(target);
    assert.equal(url.origin, origin, 'requests go only to the configured origin');
    state.requests.push({ url: target, init });
    return state.gateway.handle(new Request(url, init), url);
  };
  const client = evidenceGatewayClient({ origin, key }, { fetcher, now: () => clock });
  return { reader, call, run, access, logs, client, fetcher, state, gatewayFor, tick: ms => { clock += ms; }, now: () => clock };
}
const signed = (path, { at = Date.now(), nonce = 'n'.repeat(22) + Math.random().toString(36).slice(2), secret = key, method = 'GET' } = {}) => {
  const url = new URL(origin + path);
  return [new Request(url, { method, headers: { 'X-Rhea-Evidence-Timestamp': String(at), 'X-Rhea-Evidence-Nonce': nonce,
    'X-Rhea-Evidence-Signature': sign(secret, signedString(method, url.pathname + url.search, String(at), nonce)) } }), url];
};

test('discovery lists completed traversals of approved scopes only, without titles or rows', async t => {
  const s = await setup(t);
  const approved = await s.run(7);
  await s.run(8); // completed but not approved
  const offered = await s.client.discover();
  assert.deepEqual(offered.map(item => item.operationId), [approved.id]);
  assert.deepEqual(Object.keys(offered[0]).sort(), ['count', 'coverage', 'inProgress', 'operationId', 'pages', 'scope', 'watermark']);
  assert.equal(offered[0].count, 130);
  assert.ok(!JSON.stringify(offered).includes('Synthetic'));
  s.access.state = 'not_allowed';
  assert.deepEqual(await s.client.discover(), [], 'an origin the owner cannot read now offers nothing');
});

test('the importer ingests through the gateway: signed, pinned, digest-checked, and equal to the reader', async t => {
  const s = await setup(t);
  const done = await s.run(7);
  const local = localD1({ migrations, queriesPerInvocation: 1000 });
  const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 };
  const importer = collectionImporter({ db: local.db, evidence: s.client.evidence, access: s.client.access, now: s.now });
  assert.equal((await importer.importScope({ operationId: done.id, scope })).outcome, 'published');
  const indexed = [];
  for (let after = 0; ;) {
    const page = await scopePage(local.reader, scope, { after });
    indexed.push(...page.items.map(item => item.messageId));
    if (page.next === null) break;
    after = page.next;
  }
  const shown = [];
  for (let page = 0; page < done.pages; page++) shown.push(...(await s.call({ id: done.id, runId: done.runId, page: String(page) })).page.forum.posts.map(row => row.id));
  assert.deepEqual(indexed, shown.toSorted((a, b) => a - b));
  // Pages after the first carry the pinned watermark; every request was signed and went to the fixed origin.
  const pageRequests = s.state.requests.filter(item => /\/v1\/evidence\/[0-9a-f-]{36}\?/.test(item.url));
  assert.ok(pageRequests.slice(1).every(item => /runId=.*generation=.*head=/.test(item.url)));
  assert.ok(s.state.requests.every(item => item.init.redirect === 'manual' && item.init.headers['X-Rhea-Evidence-Signature']));
  assert.ok(s.logs.every(entry => !JSON.stringify(entry).includes('Synthetic') && !JSON.stringify(entry).includes(key)));
});

test('authentication: unsigned, wrong key, connector key, clock skew, replayed nonce and other methods are refused', async t => {
  const s = await setup(t);
  await s.run(7);
  const gw = s.state.gateway;
  const status = async ([request, url]) => (await gw.handle(request, url)).status;
  assert.equal(await status([new Request(origin + '/v1/evidence'), new URL(origin + '/v1/evidence')]), 401);
  assert.equal(await status(signed('/v1/evidence', { secret: 'W'.repeat(43) })), 401);
  const connector = new Request(origin + '/v1/evidence', { headers: { Authorization: 'Bearer ' + 'C'.repeat(43) } });
  assert.equal(await gw.handle(connector, new URL(connector.url)).then(response => response.status), 401, 'the connector key opens nothing here');
  assert.equal(await status(signed('/v1/evidence', { at: s.now() - 120_000 })), 401);
  const nonce = 'replay-nonce-0123456789abc';
  assert.equal(await status(signed('/v1/evidence', { at: s.now(), nonce })), 200);
  assert.equal(await status(signed('/v1/evidence', { at: s.now(), nonce })), 401, 'a captured request cannot be replayed');
  assert.equal(await status(signed('/v1/evidence', { at: s.now(), method: 'POST' })), 405);
  // A misconfigured or disabled gateway answers like a missing route.
  const off = s.gatewayFor(evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: 'C'.repeat(43), RHEA_EVIDENCE_SCOPES: 'publications:primary:41:7' },
    { connectorKey: 'C'.repeat(43), forum: { channelId: '41' } }));
  assert.equal((await off.handle(...signed('/v1/evidence', { at: s.now() }))).status, 404, 'reusing the connector key disables the gateway');
  assert.equal(evidenceGatewayConfig({}, {}), null);
  assert.deepEqual(evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: key, RHEA_EVIDENCE_SCOPES: 'publications:primary:99:7' },
    { forum: { channelId: '41' } }), { invalid: true }, 'a scope outside the configured forum');
});

test('authorization by scope: unapproved, revoked, tampered and administrative requests get nothing', async t => {
  const s = await setup(t);
  const approved = await s.run(7);
  const other = await s.run(8);
  const gw = () => s.state.gateway;
  const status = async path => (await gw().handle(...signed(path, { at: s.now() }))).status;
  assert.equal(await status('/v1/evidence/' + other.id + '?page=0'), 404, 'a completed traversal of an unapproved scope');
  assert.equal(await status('/v1/evidence/' + approved.id + '?page=1'), 400, 'pages after the first need the watermark');
  for (const path of ['/v1/evidence/prune', '/v1/evidence/' + approved.id + '/export', '/v1/evidence/../operations',
    '/v1/evidence/' + approved.id + "?page=0'%20OR%201=1", "/v1/evidence/access?scope=publications:primary:41:7'%3BDROP%20TABLE%20x"]) {
    assert.ok([400, 404].includes(await status(path)), path);
  }
  assert.equal(await status('/v1/evidence/access?scope=publications:primary:41:8'), 403);
  // A manipulated watermark: stale, never another traversal's page.
  const first = await s.client.evidence(approved.id);
  const stale = await s.client.evidence(approved.id, { page: 1, watermark: { ...first.watermark, generation: first.watermark.generation + 1 } });
  assert.equal(stale.stale, true);
  // Revocation: the scope leaves the approved list (a reader restart with new configuration).
  s.state.gateway = s.gatewayFor(evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: key, RHEA_EVIDENCE_SCOPES: 'publications:primary:41:8' },
    { connectorKey: 'C'.repeat(43), forum: { channelId: '41' } }));
  s.tick(61_000);
  assert.equal(await s.client.evidence(approved.id), null);
  assert.equal(await s.client.access({ kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 }), false);
  // Access lost after a request was planned: a late request gets nothing.
  s.state.gateway = s.gatewayFor(evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: key, RHEA_EVIDENCE_SCOPES: 'publications:primary:41:7' },
    { connectorKey: 'C'.repeat(43), forum: { channelId: '41' } }));
  s.tick(61_000);
  s.access.state = 'not_allowed';
  await assert.rejects(s.client.evidence(approved.id, { page: 1, watermark: first.watermark }), error => error instanceof GatewayError && error.status === 403);
  // Access that cannot be checked fails closed, as a transient error: nothing served, nothing decided.
  s.access.state = 'throw';
  await assert.rejects(s.client.evidence(approved.id), error => error.transient === true && error.status === 503);
});

test('the adapter refuses redirects, oversized or altered responses, and treats timeouts as transient', async t => {
  const s = await setup(t);
  const done = await s.run(7);
  const make = fetcher => evidenceGatewayClient({ origin, key }, { fetcher, now: s.now });
  await assert.rejects(make(async () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/' } })).evidence(done.id),
    error => error.code === 'redirect');
  await assert.rejects(make(async () => new Response('x'.repeat(3 * 1024 * 1024))).evidence(done.id), error => error.code === 'too_large');
  await assert.rejects(make(async () => { throw new DOMException('timed out', 'TimeoutError'); }).evidence(done.id), error => error.transient === true);
  // A page whose rows were altered in transit (or that belongs to another operation) fails its digest.
  const altered = make(async (target, init) => {
    const response = await s.fetcher(target, init);
    const body = await response.json();
    body.evidence.occurrences[0].messageId += 1;
    return Response.json(body, { status: response.status });
  });
  await assert.rejects(altered.evidence(done.id), error => error.code === 'digest');
  const swapped = make(async (target, init) => {
    const response = await s.fetcher(target, init);
    const body = await response.json();
    return Response.json({ ...body, operationId: crypto.randomUUID() }, { status: response.status });
  });
  await assert.rejects(swapped.evidence(done.id), error => error.code === 'malformed');
  assert.throws(() => evidenceGatewayClient({ origin: 'http://reader.example', key }), TypeError);
  assert.throws(() => evidenceGatewayClient({ origin: origin + '/path', key }), TypeError);
});

test('the gateway rate-limits a flood of requests and failed signatures', async t => {
  const s = await setup(t);
  for (let i = 0; i < 20; i++) await s.state.gateway.handle(...signed('/v1/evidence', { at: s.now(), secret: 'W'.repeat(43) }));
  assert.equal((await s.state.gateway.handle(...signed('/v1/evidence', { at: s.now(), secret: 'W'.repeat(43) }))).status, 429);
  assert.equal((await s.state.gateway.handle(...signed('/v1/evidence', { at: s.now() }))).status, 200);
  s.tick(61_000);
  assert.equal((await s.state.gateway.handle(...signed('/v1/evidence', { at: s.now() }))).status, 200);
});

test('a new gateway process rejects timestamps acceptable before its boot, including the positive skew boundary', async t => {
  const s = await setup(t);
  const boot = s.now();
  const gateway = s.gatewayFor({ key, scopes: new Set(['publications:primary:41:7']) });
  for (const offset of [0, 59_999, 60_000]) {
    s.tick(boot + offset - s.now());
    const [request, url] = signed('/v1/evidence', { at: boot + 60_000 });
    assert.equal((await gateway.handle(request, url)).status, 503);
  }
  s.tick(1);
  assert.equal((await gateway.handle(...signed('/v1/evidence', { at: s.now() }))).status, 200);
});
