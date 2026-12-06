// Foundation III-F end to end: reader deltas -> Secure Evidence Gateway -> remote client -> ingestion engine ->
// layered index view and registry. Synthetic data only, in-process, no network.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { collectionImporter } from '../convergence/importer.mjs';
import { evidenceGatewayClient } from '../convergence/gateway-client.mjs';
import { ingestionEngine } from '../convergence/ingestion.mjs';
import { scopePage, syncState } from '../convergence/view.mjs';
import { localD1 } from '../convergence/testing/local-d1.mjs';
import { evidenceGateway, evidenceGatewayConfig, sign, signedString } from '../telegram-mtproto/evidence-gateway.mjs';
import { inventoryOperations } from '../telegram-mtproto/inventory-operations.mjs';

const key = 'K'.repeat(43);
const origin = 'https://reader.example';
const owner = 'owner@example.invalid';
const migrations = join(import.meta.dirname, '..', 'convergence', 'migrations');
const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 };
const scopeKey = 'publications:primary:41:7';

async function setup(t, { ids = Array.from({ length: 130 }, (_, i) => 1000 + i * 2), legacyGateway = false } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'rhea-delta-e2e-'));
  const topic = { ids: [...ids], names: new Map() };
  const reader = inventoryOperations({ file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 5), actor: 'owner-sub',
    ownerId: '990', forum: { channelId: '41' } }, async (_operation, input) => {
    const below = input.cursor ? Number(/^i(\d+)\./.exec(input.cursor)[1]) : Infinity;
    const rows = topic.ids.filter(id => id < below).sort((a, b) => b - a).slice(0, 60);
    const more = rows.length && topic.ids.some(id => id < rows.at(-1));
    return { state: 'forum_page', forum: { channelId: '41', topicId: input.topicId, next: more ? 'i' + rows.at(-1) + '.' + 'A'.repeat(43) : null,
      posts: rows.map(id => ({ id, kind: 'document', filename: (topic.names.get(id) ?? 'Synthetic') + ' ' + id + '.mkv', sizeBytes: id })) } };
  }, { minDelay: 0, limits: { deltaOverlap: 0 } });
  t.after(async () => { await reader.stop(); await rm(folder, { recursive: true, force: true }); });
  const call = async (query, body) => {
    const url = new URL('http://reader.test/v1/operations');
    if (query) url.search = new URLSearchParams(query);
    return (await reader.handle(new Request(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) } : undefined), url)).json();
  };
  const wait = async (check, label) => {
    for (let i = 0; i < 800; i++) {
      const value = await check();
      if (value) return value;
      await delay(5);
    }
    assert.fail('timed out: ' + label);
  };
  const full = async () => {
    const existing = (await reader.maintenance.evidenceIndex(() => true))[0];
    if (!existing) {
      const { operation } = await call(null, { action: 'start', origin: 'primary', topicId: 7, key: crypto.randomUUID() });
      return wait(async () => { const row = (await call({ id: operation.id })).operation; return row.state === 'completed' && row; }, 'full');
    }
    const row = (await call({ id: existing.operationId })).operation;
    await call(null, { id: row.id, runId: row.runId, action: 'retry' });
    return wait(async () => { const next = (await call({ id: row.id })).operation; return next.state === 'completed' && next.runId !== row.runId && next; }, 'retry');
  };
  const sync = async id => {
    const started = await reader.maintenance.synchronize(id);
    assert.equal(started.state, 'queued', JSON.stringify(started));
    await wait(async () => !(await reader.maintenance.syncStatus(id)).sync, 'delta');
    return started.delta;
  };
  let clock = Date.now() - 61_000;
  const maintenance = legacyGateway ? { evidenceIndex: reader.maintenance.evidenceIndex, evidence: reader.maintenance.evidence } : reader.maintenance;
  const access = { state: 'connected' };
  const gateway = evidenceGateway({ config: evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: key, RHEA_EVIDENCE_SCOPES: scopeKey },
    { connectorKey: 'C'.repeat(43), forum: { channelId: '41' } }), maintenance, now: () => clock, checkAccess: async () => access.state });
  clock += 61_000;
  const requests = [];
  const fetcher = async (target, init) => {
    const url = new URL(target);
    requests.push(target);
    return gateway.handle(new Request(url, init), url);
  };
  const client = evidenceGatewayClient({ origin, key }, { fetcher, now: () => clock });
  const local = localD1({ migrations, queriesPerInvocation: 1e9 });
  await local.db.prepare('INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, ?, ?)').bind(scopeKey, 1, owner).run();
  const engine = (options = {}) => ingestionEngine({ db: local.db, gateway: client, now: () => clock, owner, ...options });
  const drain = async (options) => {
    const e = engine(options);
    const created = await e.discover();
    const outcomes = [];
    for (let i = 0; i < 400; i++) {
      const done = await e.tick({ maxUnits: 5 });
      outcomes.push(...done);
      if (!done.length) break;
      clock += 1000;
    }
    return { created, outcomes };
  };
  const view = async (token, from = 0) => {
    const items = [];
    let page;
    for (let after = from; ;) {
      page = await scopePage(local.db, scope, { after, ...(token && { run: token }) });
      if (page.state !== 'ok') return page;
      items.push(...page.items);
      token = page.run;
      if (page.next === null) break;
      after = page.next;
    }
    return { ...page, items };
  };
  const q = (sql, ...params) => local.sqlite.prepare(sql).all(...params).map(row => ({ ...row }));
  return { reader, call, topic, full, sync, client, gateway, local, engine, drain, view, q, access, requests, tick: ms => { clock += ms; }, now: () => clock };
}

test('a delta becomes the next published layer: new items appear, marked recent, without touching earlier ones', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  const before = await s.view();
  assert.equal(before.count, 130);
  s.topic.ids.push(2001, 2003, 2005);
  const deltaId = await s.sync(done.id);
  const { created } = await s.drain();
  assert.equal(created.length, 1);
  const job = s.q("SELECT kind, delta_id, state FROM ingestion_job WHERE kind = 'delta'")[0];
  assert.deepEqual(job, { kind: 'delta', delta_id: deltaId, state: 'completed' });
  const after = await s.view();
  assert.equal(after.count, 133);
  assert.equal(after.incremental.layers, 1);
  assert.equal(after.incremental.added, 3);
  assert.deepEqual(after.items.filter(item => item.recent).map(item => item.messageId), [2001, 2003, 2005]);
  assert.deepEqual(after.items.filter(item => !item.recent), before.items, 'every earlier item is unchanged');
  assert.ok(after.run.endsWith('#1'));
  // Registry: the new occurrences, appeared once each; nothing removed.
  assert.equal(s.q('SELECT count(*) AS n FROM occurrence WHERE removed_run IS NULL')[0].n, 133);
  assert.equal(s.q("SELECT count(*) AS n FROM item_history WHERE event = 'appeared' AND run_key LIKE '%#1'")[0].n, 3);
  assert.equal(s.q("SELECT count(*) AS n FROM item_history WHERE event = 'removed'")[0].n, 0);
  const state = await syncState(s.local.db, scope, { now: s.now() });
  assert.equal(state.content, 'confirmed_with_recent');
  assert.equal(state.recent, 3);
  assert.equal(state.coverage, 'verified');
  assert.ok(state.syncedAt);
  assert.ok(!JSON.stringify(state).includes('Synthetic'));
});

test('replays, repeated pages and lost responses change nothing; history is never multiplied', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(...Array.from({ length: 70 }, (_, i) => 3000 + i));
  const deltaId = await s.sync(done.id);
  const importer = (extra = {}) => collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: s.client.delta,
    access: s.client.access, now: s.now, ...extra });
  // Page by page, each page staged twice (the second call is a lost response being retried).
  const stepper = importer({ separatePhases: true, maxPagesPerCall: 1 });
  assert.equal((await stepper.applyDelta({ operationId: done.id, deltaId, scope })).outcome, 'in_progress');
  const staged = s.q('SELECT pages_staged, rows_staged FROM delta_layer')[0];
  const replayFirst = importer({ separatePhases: true, maxPagesPerCall: 1 });
  assert.equal((await replayFirst.applyDelta({ operationId: done.id, deltaId, scope })).outcome, 'in_progress');
  assert.equal(s.q('SELECT pages_staged FROM delta_layer')[0].pages_staged, staged.pages_staged + 1, 'the next page, not the same one');
  assert.equal((await importer().applyDelta({ operationId: done.id, deltaId, scope })).outcome, 'published');
  const counts = () => ({ occurrences: s.q('SELECT count(*) AS n FROM occurrence')[0].n, history: s.q('SELECT count(*) AS n FROM item_history')[0].n,
    events: s.q("SELECT count(*) AS n FROM import_event WHERE outcome = 'published'")[0].n, seq: s.q('SELECT published_seq FROM scope')[0].published_seq });
  const once = counts();
  for (let i = 0; i < 3; i++) assert.equal((await importer().applyDelta({ operationId: done.id, deltaId, scope })).outcome, 'replayed');
  await s.drain();
  assert.deepEqual(counts(), once);
  assert.equal(once.seq, 1);
  assert.equal(once.occurrences, 200);
});

test('a delta never tombstones: a deleted post stays until a full traversal proves its absence', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.splice(s.topic.ids.indexOf(1010), 1);
  s.topic.ids.push(2101);
  await s.sync(done.id);
  await s.drain();
  assert.equal(s.q('SELECT removed_run FROM occurrence WHERE message_id = 1010')[0].removed_run, null);
  assert.ok((await s.view()).items.some(item => item.messageId === 1010), 'still shown: no delta can prove a removal');
  // An empty delta is no evidence either.
  await s.sync(done.id);
  await s.drain();
  assert.equal(s.q('SELECT published_seq FROM scope')[0].published_seq, 2);
  assert.equal(s.q('SELECT added FROM delta_layer WHERE seq = 2')[0].added, 0);
  assert.equal(s.q("SELECT count(*) AS n FROM item_history WHERE event = 'removed'")[0].n, 0);
  // The full traversal is the proof.
  await s.full();
  await s.drain();
  assert.ok(s.q('SELECT removed_run FROM occurrence WHERE message_id = 1010')[0].removed_run);
  const view = await s.view();
  assert.equal(view.incremental, undefined, 'the new run starts without layers');
  assert.ok(view.items.some(item => item.messageId === 2101) && !view.items.some(item => item.recent), '2101 is now confirmed');
  assert.equal(s.q('SELECT removed_run FROM occurrence WHERE message_id = 2101')[0].removed_run, null);
});

test('a delta over another run is never applied; deltas apply only in chain order', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(4001);
  const first = await s.sync(done.id);
  s.topic.ids.push(4003);
  const second = await s.sync(done.id);
  const importer = collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: s.client.delta, access: s.client.access, now: s.now });
  assert.deepEqual(await importer.applyDelta({ operationId: done.id, deltaId: second, scope }), { outcome: 'stale', reason: 'chain' });
  assert.equal(s.q('SELECT published_seq FROM scope')[0].published_seq, 0);
  assert.equal((await importer.applyDelta({ operationId: done.id, deltaId: first, scope })).outcome, 'published');
  assert.equal((await importer.applyDelta({ operationId: done.id, deltaId: second, scope })).outcome, 'published');
  assert.deepEqual(s.q('SELECT seq, added FROM delta_layer ORDER BY seq'), [{ seq: 1, added: 1 }, { seq: 2, added: 1 }]);

  // A delta of a base that is no longer published: refused, closed, nothing changes.
  s.topic.ids.push(4005);
  const old = await s.sync(done.id);
  const oldEvidence = await s.reader.maintenance.deltaEvidence(done.id, { delta: old });
  const fixed = async (id, deltaId, input) => deltaId === old ? { ...oldEvidence, page: input.page } : s.client.delta(id, deltaId, input);
  await s.full();
  await s.drain();
  const run = s.q('SELECT published_run, published_seq FROM scope')[0];
  const stale = collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: fixed, access: s.client.access, now: s.now });
  assert.deepEqual(await stale.applyDelta({ operationId: done.id, deltaId: old, scope }), { outcome: 'stale', reason: 'base_changed' });
  assert.deepEqual(s.q('SELECT published_run, published_seq FROM scope')[0], run);
  // The reader retired it with its base: the gateway does not have it any more.
  assert.equal(await s.client.delta(done.id, old), null);
});

test('FULL versus DELTA: an old delta writer is rejected after a full publishes, in either order', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(5001, 5003);
  const deltaId = await s.sync(done.id);
  const oldEvidence = await s.reader.maintenance.deltaEvidence(done.id, { delta: deltaId });
  const pinnedOld = async (_id, _delta, input) => ({ ...oldEvidence, page: input.page });
  // 1. The delta starts (its layer is staged), 2. a full traversal takes the scope, 3. publishes, 4. the delta resumes.
  const deltaWriter = collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: pinnedOld, access: s.client.access, now: s.now,
    separatePhases: true, maxPagesPerCall: 1 });
  assert.equal((await deltaWriter.applyDelta({ operationId: done.id, deltaId, scope })).outcome, 'in_progress');
  await s.full();
  await s.drain();
  const published = s.q('SELECT published_run, published_seq FROM scope')[0];
  const resumed = collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: pinnedOld, access: s.client.access, now: s.now });
  assert.deepEqual(await resumed.applyDelta({ operationId: done.id, deltaId, scope }), { outcome: 'stale', reason: 'base_changed' });
  assert.deepEqual(s.q('SELECT published_run, published_seq FROM scope')[0], published);
  assert.equal(s.q("SELECT status FROM delta_layer WHERE delta_id = ?", deltaId)[0].status, 'stale');

  // Reverse: a full traversal is staging when a delta of the current run publishes; the full still publishes
  // (it extends the same run) and replaces the view; its traversal already contains the delta's posts.
  s.topic.ids.push(5005);
  const next = await s.sync(done.id);
  const fullWriter = collectionImporter({ db: s.local.db, evidence: s.client.evidence, access: s.client.access, now: s.now, separatePhases: true, maxPagesPerCall: 1 });
  s.topic.ids.push(5007);
  const later = await s.full();
  assert.equal((await fullWriter.importScope({ operationId: later.id, scope })).outcome, 'in_progress');
  // The reader retired `next` with the new traversal: its evidence is gone and nothing is applied.
  const importer = collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: s.client.delta, access: s.client.access, now: s.now });
  assert.equal((await importer.applyDelta({ operationId: done.id, deltaId: next, scope })).outcome, 'stale');
  const finished = collectionImporter({ db: s.local.db, evidence: s.client.evidence, access: s.client.access, now: s.now });
  assert.equal((await finished.importScope({ operationId: later.id, scope })).outcome, 'published');
  const view = await s.view();
  assert.ok([5001, 5003, 5005, 5007].every(id => view.items.some(item => item.messageId === id)));
});

test('a stale writer holding an expired lease cannot publish a layer', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(6001);
  const deltaId = await s.sync(done.id);
  let clock = s.now();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const slow = collectionImporter({ db: s.local.db, evidence: s.client.evidence, access: s.client.access, now: () => clock, leaseMs: 1000,
    deltaEvidence: async (...args) => { const reply = await s.client.delta(...args); await blocked; return reply; } });
  const pending = slow.applyDelta({ operationId: done.id, deltaId, scope });
  await delay(20);
  clock += 5000; // its lease expired while it waited
  const fast = collectionImporter({ db: s.local.db, evidence: s.client.evidence, deltaEvidence: s.client.delta, access: s.client.access, now: () => clock });
  assert.equal((await fast.applyDelta({ operationId: done.id, deltaId, scope })).outcome, 'published');
  release();
  const outcome = await pending;
  assert.ok(['competing', 'replayed'].includes(outcome.outcome), JSON.stringify(outcome));
  assert.equal(s.q('SELECT published_seq FROM scope')[0].published_seq, 1);
  assert.equal(s.q('SELECT count(*) AS n FROM delta_item')[0].n, 1);
});

test('a pinned view never mixes versions while layers are published', async t => {
  const s = await setup(t, { ids: Array.from({ length: 250 }, (_, i) => 1000 + i * 2) });
  const done = await s.full();
  await s.drain();
  const first = await scopePage(s.local.db, scope);
  s.topic.ids.push(3000, 3002); // new posts always get higher message IDs
  await s.sync(done.id);
  await s.drain();
  const rest = await s.view(first.run, first.next);
  const ids = [...first.items, ...rest.items].map(item => item.messageId);
  assert.equal(ids.length, 250, 'the view the reader started from, to its end');
  assert.ok(!ids.includes(3000) && !ids.includes(3002));
  const fresh = await s.view();
  assert.equal(fresh.items.length, 252);
  assert.ok(fresh.run.endsWith('#1'));
  assert.equal((await scopePage(s.local.db, scope, { run: fresh.run.replace('#1', '#9') })).state, 'changed');
});

test('revocation, scope pause and the daily budget stop delta jobs', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(7001);
  await s.sync(done.id);
  const e = s.engine();
  assert.deepEqual(await e.scopeControl(scopeKey, 'pause'), { scope: scopeKey, paused: true });
  await e.discover();
  assert.deepEqual(await e.tick(), [], 'a paused scope runs nothing');
  assert.equal((await syncState(s.local.db, scope)).paused, true);
  assert.deepEqual(await e.scopeControl(scopeKey, 'resume'), { scope: scopeKey, paused: false });
  s.local.sqlite.prepare('UPDATE approved_scope SET revoked_at = 1').run();
  assert.deepEqual(await e.tick(), [], 'revoked: nothing is claimed');
  s.local.sqlite.prepare('UPDATE approved_scope SET revoked_at = NULL').run();
  s.local.sqlite.prepare('UPDATE budget_day SET estimated = limit_rows').run();
  const outcome = await e.tick();
  assert.equal(outcome[0].state, 'waiting_quota');
  assert.equal(s.q('SELECT published_seq FROM scope')[0].published_seq, 0);
});

test('compatibility: an older gateway offers no deltas; formats are never confused', async t => {
  const s = await setup(t, { legacyGateway: true });
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(8001);
  const deltaId = await s.sync(done.id);
  const offered = await s.client.discover();
  assert.equal(offered[0].deltas, undefined, 'no capability, no deltas');
  const { created } = await s.drain();
  assert.deepEqual(created, []);
  assert.equal(await s.client.delta(done.id, deltaId), null);
  // A full page offered where a delta is expected (and the reverse) fails safely.
  const fullPage = await s.reader.maintenance.evidence(done.id, { page: 0 });
  const confused = collectionImporter({ db: s.local.db, evidence: s.client.evidence, access: s.client.access, now: s.now,
    deltaEvidence: async () => fullPage });
  assert.deepEqual(await confused.applyDelta({ operationId: done.id, deltaId, scope }), { outcome: 'failed', reason: 'format' });
  const deltaPage = await s.reader.maintenance.deltaEvidence(done.id, { delta: deltaId });
  const reversed = collectionImporter({ db: s.local.db, evidence: async () => deltaPage, access: s.client.access, now: s.now });
  assert.equal((await reversed.importScope({ operationId: done.id, scope })).reason, 'format');
  assert.equal(s.q('SELECT published_seq FROM scope')[0].published_seq, 0);
});

test('the delta route keeps every gateway check: signature, approved scope, listed delta and live access', async t => {
  const s = await setup(t);
  const done = await s.full();
  s.topic.ids.push(9001);
  const deltaId = await s.sync(done.id);
  const path = '/v1/evidence/' + done.id + '/delta/' + deltaId + '?page=0';
  const request = (target, { secret = key } = {}) => {
    const url = new URL(origin + target);
    const at = String(s.now());
    const nonce = 'n'.repeat(22) + Math.random().toString(36).slice(2);
    return s.gateway.handle(new Request(url, { headers: { 'X-Rhea-Evidence-Timestamp': at, 'X-Rhea-Evidence-Nonce': nonce,
      'X-Rhea-Evidence-Signature': sign(secret, signedString('GET', url.pathname + url.search, at, nonce)) } }), url);
  };
  assert.equal((await request(path)).status, 200);
  assert.equal((await request(path, { secret: 'X'.repeat(43) })).status, 401);
  assert.equal((await request(path.replace('page=0', 'page=0&extra=1'))).status, 400);
  assert.equal((await request('/v1/evidence/' + done.id + '/delta/' + crypto.randomUUID() + '?page=0')).status, 404);
  s.access.state = 'not_allowed';
  assert.equal((await request(path)).status, 403);
  s.access.state = 'connected';
  const body = await (await request(path)).json();
  assert.equal(body.evidence.format, 'rhea-inventory-delta-v1');
  assert.ok(body.evidence.digest);
});

test('directories stay full-only: new, renamed and reordered topics are recognised by topic ID (#166 forms)', async () => {
  const local = localD1({ migrations, queriesPerInvocation: 1e9 });
  const directory = { kind: 'directory', origin: 'primary', channelId: '41' };
  let topics = [{ id: 3, title: 'Letter A [NEW]' }, { id: 5, title: 'B' }, { id: 9, title: '#' }];
  let run = 0;
  const evidence = async (_id, { watermark } = {}) => {
    const mark = { runId: 'run-' + run, generation: run, head: String(run).repeat(64).slice(0, 64), completedAt: run };
    if (watermark && watermark.runId !== mark.runId) return { stale: true };
    return { format: 'rhea-inventory-evidence-v2', scope: { kind: 'directory', origin: 'primary', channelId: '41' }, watermark: mark,
      coverage: 'verified', count: topics.length, pages: 1, page: 0, next: null,
      occurrences: topics.map(topic => ({ origin: 'primary', channelId: '41', topicId: topic.id, title: topic.title })) };
  };
  const importer = collectionImporter({ db: local.db, evidence, access: async () => true });
  run = 1;
  assert.equal((await importer.importScope({ operationId: 'dir', scope: directory })).outcome, 'published');
  assert.deepEqual((await syncState(local.db, directory)).topics, { legacy: 1, letter: 1, number: 1 });
  // Reordered (activity order), one renamed, one new: identities by topic ID, the rename is history.
  topics = [{ id: 12, title: 'C' }, { id: 9, title: '#' }, { id: 5, title: 'B (renamed)' }, { id: 3, title: 'Letter A [NEW]' }];
  run = 2;
  assert.equal((await importer.importScope({ operationId: 'dir', scope: directory })).outcome, 'published');
  const rows = local.sqlite.prepare('SELECT topic_id, title FROM directory_topic ORDER BY topic_id').all().map(row => ({ ...row }));
  assert.deepEqual(rows.map(row => row.topic_id), [3, 5, 9, 12]);
  assert.deepEqual(local.sqlite.prepare("SELECT item_id, detail FROM item_history WHERE event = 'retitled'").all().map(row => ({ ...row })), [{ item_id: 5, detail: 'B' }]);
  assert.deepEqual((await syncState(local.db, directory)).topics, { legacy: 1, letter: 1, number: 1, other: 1 });
});

test('losing access interrupts a delta; it resumes in order once access returns', async t => {
  const s = await setup(t);
  const done = await s.full();
  await s.drain();
  s.topic.ids.push(9101, 9103);
  await s.sync(done.id);
  const engine = s.engine();
  assert.equal((await engine.discover()).length, 1, 'offered while the owner can read the origin');
  s.access.state = 'not_allowed';
  await engine.tick();
  assert.equal(s.q("SELECT state FROM ingestion_job WHERE kind = 'delta'")[0].state, 'interrupted');
  assert.equal(s.q('SELECT available, published_seq FROM scope')[0].available, 0);
  assert.equal((await scopePage(s.local.db, scope)).state, 'unavailable');
  s.access.state = 'connected';
  const job = s.q("SELECT job_id, version FROM ingestion_job WHERE kind = 'delta'")[0];
  assert.ok((await s.engine().control(job.job_id, job.version, 'resume')).job);
  await s.drain();
  assert.deepEqual(s.q('SELECT available, published_seq FROM scope')[0], { available: 1, published_seq: 1 });
});

test('layered pages equal a naive merge of the snapshot and every layer, newest version winning', async () => {
  const { deltaBench } = await import('../convergence/testing/delta-bench.mjs');
  const local = localD1({ migrations, queriesPerInvocation: 1e9 });
  // A base of 700 items, then layers that add items and revise 230 snapshot items (more than two pages).
  await deltaBench(local.db, { base: 700, sizes: [1, 120, 7], revisions: 230 });
  const s = local.sqlite;
  const run = s.prepare('SELECT published_run, published_seq FROM scope WHERE topic_id = 7').get();
  const expected = new Map(s.prepare('SELECT item_id, filename FROM snapshot_item WHERE run_key = ?').all(run.published_run).map(row => [row.item_id, row.filename]));
  for (const row of s.prepare(`SELECT d.item_id, d.filename FROM delta_item d JOIN delta_layer l USING (delta_id)
      WHERE l.run_key = ? AND l.status = 'published' ORDER BY l.seq`).all(run.published_run)) expected.set(row.item_id, row.filename);
  const shown = [];
  for (let after = 0; ;) {
    const page = await scopePage(local.db, { ...scope, topicId: 7 }, { after });
    shown.push(...page.items.map(item => [item.messageId, item.filename]));
    if (page.next === null) break;
    after = page.next;
  }
  assert.deepEqual(shown, [...expected].sort((a, b) => a[0] - b[0]));
  const plan = s.prepare(`EXPLAIN QUERY PLAN SELECT * FROM snapshot_item i WHERE i.run_key = 'x' AND i.item_id > 0 ORDER BY i.item_id LIMIT 101`).all();
  assert.ok(plan.every(step => !/^SCAN i\b/.test(step.detail)), 'the snapshot side is a range seek, not a scan');
});

test('a matching predecessor cannot bridge a different frontier or change range between pages', async t => {
  const s = await setup(t);
  const full = await s.full();
  await s.drain();
  s.topic.ids.push(2001);
  await s.sync(full.id);
  await s.drain();
  s.topic.ids.push(...Array.from({length:70}, (_, i) => 3000 + i));
  const deltaId = await s.sync(full.id);
  for (const mode of ['gap', 'page-range', 'frontier-without-row']) {
    const importer = collectionImporter({db:s.local.db, access:s.client.access, evidence:s.client.evidence,
      deltaEvidence: async (...args) => {
        const page = await s.client.delta(...args);
        if (mode === 'gap') page.range.after++;
        if (mode === 'frontier-without-row' || (mode === 'page-range' && page.page > 0)) page.range.through++;
        return page;
      }});
    const result = await importer.applyDelta({operationId:full.id, deltaId, scope});
    assert.ok(['stale','failed'].includes(result.outcome), mode + ': ' + result.outcome);
    assert.equal((await s.view()).incremental.layers, 1);
  }
});

test('nine unseen reader deltas preserve the published view until a new full traversal', async t => {
  const s = await setup(t);
  const full = await s.full();
  await s.drain();
  const pinned = await s.view();
  for (let i=0; i<9; i++) { s.topic.ids.push(9000+i); await s.sync(full.id); }
  const offered = await s.client.discover();
  assert.equal(offered[0].deltas.length, 8);
  assert.notEqual(offered[0].deltas[0].prev, null);
  assert.equal((await s.drain()).created.length, 0);
  assert.deepEqual(await s.view(), pinned);
  assert.equal((await syncState(s.local.db,scope)).waiting.reason,'delta_gap');
  await s.full();
  await s.drain();
  assert.equal((await s.view()).count, pinned.count+9);
});

test('a scope pause while evidence is in flight fences the unit even after immediate resume', async t => {
  const s=await setup(t);
  const full=await s.full();
  await s.drain();
  s.topic.ids.push(9901);
  await s.sync(full.id);
  const controls=s.engine();
  await controls.discover();
  const gateway={...s.client, delta:async (...args)=>{
    const page=await s.client.delta(...args);
    assert.equal((await controls.scopeControl(scopeKey,'pause')).paused,true);
    assert.equal((await controls.scopeControl(scopeKey,'resume')).paused,false);
    return page;
  }};
  await s.engine({gateway}).tick({maxUnits:1});
  assert.equal(s.q('SELECT count(*) AS n FROM delta_page')[0].n,0);
  assert.equal(s.q('SELECT published_seq FROM scope')[0].published_seq,0);
  await s.drain();
  assert.equal((await s.view()).items.at(-1).messageId,9901);
});

test('the sixty-fifth layer requests a full traversal and preserves the sixty-fourth view', async () => {
  const {deltaBench}=await import('../convergence/testing/delta-bench.mjs');
  const local=localD1({migrations,queriesPerInvocation:1e9});
  const result=await deltaBench(local.db,{base:10,sizes:Array(65).fill(1),revisions:0});
  const layers=result.filter(x=>x.label==='delta:1');
  assert.ok(layers.slice(0,64).every(x=>x.outcome==='published'));
  assert.equal(layers[64].outcome,'needs_full');
  assert.equal((await scopePage(local.db,scope)).count,74);
  assert.equal(local.sqlite.prepare('SELECT published_seq FROM scope').get().published_seq,64);
});

test('a replacement full preserves the history of a published layer still awaiting reconciliation', async t => {
  const s=await setup(t);
  const full=await s.full();
  await s.drain();
  s.topic.ids.push(9903);
  const deltaId=await s.sync(full.id);
  const stepper=collectionImporter({db:s.local.db,evidence:s.client.evidence,deltaEvidence:s.client.delta,access:s.client.access,separatePhases:true});
  const input={operationId:full.id,scope,deltaId};
  assert.equal((await stepper.applyDelta(input)).outcome,'in_progress');
  assert.equal((await stepper.applyDelta(input)).outcome,'published');
  assert.equal((await s.view()).historyCurrent,false);
  s.topic.ids.pop();
  await s.full();
  await s.drain();
  assert.deepEqual(s.q('SELECT event FROM item_history WHERE item_id=9903 ORDER BY observed_at,event').map(x=>x.event),['appeared','removed']);
});

test('overdue approved backup work gets a turn while fresh primary work is runnable', async t => {
  const s=await setup(t);
  await s.full();
  const engine=s.engine();
  const [primary]=await engine.discover();
  assert.ok(primary);
  const backup='publications:backup:42:7';
  s.local.sqlite.prepare('INSERT INTO approved_scope(scope_key,approved_at,approved_by) VALUES (?,1,?)').run(backup,owner);
  s.local.sqlite.prepare(`INSERT INTO ingestion_job(job_id,scope_key,operation_id,evidence_run,generation,head,pages,count,state,created_at,updated_at,next_run_at)
    SELECT 'overdue',?,operation_id,evidence_run,generation,head,pages,count,'queued',created_at,updated_at,? FROM ingestion_job WHERE job_id=?`).run(backup,s.now()-3600001,primary);
  const [unit]=await engine.tick({maxUnits:1});
  assert.equal(unit.jobId,'overdue');
});
