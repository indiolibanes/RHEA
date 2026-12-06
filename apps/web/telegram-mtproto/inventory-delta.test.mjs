// Incremental reads (Foundation III-F): deltas on the segmented inventory store. Synthetic data only: an
// artificial topic whose posts come newest first, paged by message ID, as Telegram's topic history does.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { inventoryOperations, syncPolicy } from './inventory-operations.mjs';

const topicId = 7;
// posts: the topic's current posts (ids). Pages: `per` posts with id below the cursor, newest first.
function topic({ ids = Array.from({ length: 23 }, (_, i) => 100 + i * 3), per = 5, script } = {}) {
  const state = { ids: [...ids], reads: [], edits: new Map() };
  const reader = async (operation, input, signal) => {
    state.reads.push({ operation, cursor: input.cursor ?? null });
    const scripted = await script?.(state.reads.length, input, signal);
    if (scripted) return scripted;
    if (operation === 'forumtopics') return { state: 'forum_topics', forum: { channelId: '41', next: null, topics: [{ id: topicId, title: 'T' }] } };
    const below = input.cursor ? Number(/^i(\d+)\./.exec(input.cursor)[1]) : Infinity;
    const rows = state.ids.filter(id => id < below).sort((a, b) => b - a).slice(0, per);
    const more = rows.length && state.ids.some(id => id < rows.at(-1));
    return { state: 'forum_page', forum: { channelId: '41', topicId, next: more ? 'i' + rows.at(-1) + '.' + 'A'.repeat(43) : null,
      posts: rows.map(id => ({ id, kind: 'document', filename: (state.edits.get(id) ?? 'file') + '-' + id + '.mkv', sizeBytes: 1000 + id })) } };
  };
  return { reader, state };
}

async function fixture(t, reader, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'rhea-delta-'));
  const config = { file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 17), actor: 'owner-sub', ownerId: '990',
    key: 'a'.repeat(43), forum: { channelId: '41' } };
  const running = new Set();
  t.after(async () => {
    for (const instance of running) await instance.stop();
    await rm(folder, { recursive: true, force: true });
  });
  const open = (extra = {}) => {
    const instance = inventoryOperations(config, reader, { minDelay: 2, ...options, ...extra });
    running.add(instance);
    const call = async (query, body) => {
      const url = new URL('http://reader.test/v1/operations');
      if (query) url.search = new URLSearchParams(query);
      const response = await instance.handle(new Request(url, body ? { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined), url);
      return { status: response.status, ...await response.json() };
    };
    return { instance, call, m: instance.maintenance, async stop() { running.delete(instance); await instance.stop(); } };
  };
  return { open };
}

async function until(check, label) {
  for (let i = 0; i < 800; i++) {
    const value = await check();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Timed out waiting for ' + label);
}
const completedFull = async (service, key = randomUUID()) => {
  const { operation } = await service.call(null, { action: 'start', origin: 'primary', topicId, key });
  return until(async () => { const row = (await service.call({ id: operation.id })).operation; return row.state === 'completed' && row; }, 'full traversal');
};
const synced = (service, id) => until(async () => { const status = await service.m.syncStatus(id); return !status.sync && status.last && status; }, 'delta');
async function deltaRows(service, id, deltaId) {
  const rows = [];
  for (let page = 0; ; page++) {
    const evidence = await service.m.deltaEvidence(id, { delta: deltaId, page });
    rows.push(...evidence.occurrences);
    if (evidence.next === null) return { evidence, rows };
  }
}

test('a delta reads only the posts after the frontier, in order, and chains to the previous delta', async t => {
  const { reader, state } = topic();
  const service = (await fixture(t, reader)).open();
  const full = await completedFull(service);
  const fullIndex = (await service.m.evidenceIndex(() => true))[0];
  state.ids.push(200, 201, 205, 230, 231, 232, 240);
  state.reads.length = 0;
  const started = await service.m.synchronize(full.id, { overlap: 0 });
  assert.equal(started.state, 'queued');
  assert.equal((await service.m.synchronize(full.id, { overlap: 0 })).delta, started.delta, 'asking again while it runs returns the same delta');
  const status = await synced(service, full.id);
  assert.equal(status.last.state, 'completed');
  assert.equal(status.deltas.length, 1);
  assert.equal(status.deltas[0].added, 7);
  // Two pages of 5 reach the frontier: the read stopped there instead of traversing the 23 older posts.
  assert.equal(state.reads.length, 2);
  const { evidence, rows } = await deltaRows(service, full.id, status.deltas[0].deltaId);
  assert.equal(evidence.format, 'rhea-inventory-delta-v1');
  assert.equal(evidence.kind, 'delta');
  assert.deepEqual(evidence.base, fullIndex.watermark, 'the base is the confirmed watermark, not a message ID');
  assert.equal(evidence.prev, null);
  assert.equal(evidence.range.after, 166);
  assert.equal(evidence.range.through, 240);
  assert.deepEqual(rows.map(row => row.messageId).filter(id => id > 166), [240, 232, 231, 230, 205, 201, 200]);
  // The full evidence is unchanged: a delta never replaces the traversal.
  const index = (await service.m.evidenceIndex(() => true))[0];
  assert.deepEqual(index.watermark, fullIndex.watermark);
  assert.equal(index.count, 23);
  assert.deepEqual(index.deltas.map(delta => delta.deltaId), [status.deltas[0].deltaId]);

  // A second delta with nothing new is empty and extends the first.
  state.reads.length = 0;
  const second = await service.m.synchronize(full.id, { overlap: 0 });
  assert.equal(second.state, 'queued');
  const after = await synced(service, full.id);
  assert.equal(after.deltas.length, 2);
  const empty = await service.m.deltaEvidence(full.id, { delta: second.delta, page: 0 });
  assert.equal(empty.prev, status.deltas[0].deltaId);
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.occurrences, []);
  assert.equal(empty.range.after, 240);
  assert.equal(state.reads.length, 1);
});

test('older posts on the stopping page are re-read as bounded revisions; absent posts are never reported', async t => {
  const { reader, state } = topic();
  const service = (await fixture(t, reader)).open();
  const full = await completedFull(service);
  state.ids.push(300);
  state.ids.splice(state.ids.indexOf(163), 1); // deleted after the traversal
  state.edits.set(166, 'renamed');
  await service.m.synchronize(full.id, { overlap: 2 });
  const status = await synced(service, full.id);
  const { rows } = await deltaRows(service, full.id, status.deltas[0].deltaId);
  assert.deepEqual(rows.map(row => row.messageId), [300, 166, 160], 'one new post and two revisions, no more');
  assert.equal(rows[1].filename, 'renamed-166.mkv');
  assert.ok(!rows.some(row => row.messageId === 163), 'a deleted post is simply not observed');
  assert.equal(status.deltas[0].added, 1);
});

test('order violations and repeated pages restart the delta; persistent ones require a full traversal', async t => {
  let broken = 0;
  const { reader, state } = topic({ script: (_n, input) => {
    if (broken && input.topicId && input.cursor) {
      broken--;
      return { state: 'forum_page', forum: { channelId: '41', topicId, next: null, posts: [{ id: 999, kind: 'document' }] } };
    }
  } });
  const service = (await fixture(t, reader)).open();
  const full = await completedFull(service);
  state.ids.push(400, 401, 402, 403, 404, 405, 406);
  broken = 1;
  await service.m.synchronize(full.id, { overlap: 0 });
  let status = await synced(service, full.id);
  assert.equal(status.last.state, 'completed', 'one bad page: restarted from the frontier');
  const { rows } = await deltaRows(service, full.id, status.deltas[0].deltaId);
  assert.deepEqual(rows.map(row => row.messageId), [406, 405, 404, 403, 402, 401, 400]);

  state.ids.push(500, 501, 502, 503, 504, 505);
  broken = 10;
  await service.m.synchronize(full.id, { overlap: 0 });
  status = await synced(service, full.id);
  assert.equal(status.last.state, 'failed');
  assert.equal(status.last.reason, 'reconciliation_required');
  assert.equal(status.last.needsFull, true);
  assert.equal(status.deltas.length, 1, 'nothing of the failed delta is kept');
});

test('a gap larger than the delta page limit needs a full traversal', async t => {
  const { reader, state } = topic({ per: 2 });
  const service = (await fixture(t, reader, { limits: { deltaPages: 3 } })).open();
  const full = await completedFull(service);
  state.ids.push(...Array.from({ length: 12 }, (_, i) => 900 + i));
  await service.m.synchronize(full.id, { overlap: 0 });
  const status = await synced(service, full.id);
  assert.equal(status.last.reason, 'reconciliation_required');
  assert.equal(status.last.cause, 'page_limit');
});

test('FloodWait and connector failures wait and resume; blocked access ends the delta without evidence', async t => {
  let mode = null;
  const { reader, state } = topic({ script: (_n, input) => {
    if (!input.topicId || !mode) return;
    const now = mode;
    mode = null;
    if (now === 'flood') return { state: 'rate_limited', retryAt: Date.now() + 40 };
    if (now === 'busy') return { state: 'busy' };
    if (now === 'denied') return { state: 'not_allowed' };
  } });
  const service = (await fixture(t, reader)).open();
  const full = await completedFull(service);
  state.ids.push(600);
  mode = 'flood';
  await service.m.synchronize(full.id, { overlap: 0 });
  await until(async () => (await service.m.syncStatus(full.id)).sync?.state === 'waiting_telegram', 'FloodWait');
  let status = await synced(service, full.id);
  assert.equal(status.last.state, 'completed');
  state.ids.push(601);
  mode = 'denied';
  await service.m.synchronize(full.id, { overlap: 0 });
  status = await synced(service, full.id);
  assert.equal(status.last.state, 'blocked');
  assert.equal(status.last.reason, 'not_allowed');
  assert.equal(status.deltas.length, 1);
});

test('a crash after a delta page is written resumes from the last committed page, each post once', async t => {
  const { reader, state } = topic();
  let fail = 0;
  let written = 0;
  // The second page is written but its root never commits: the first page (committed) stays, the second is
  // read again after the restart.
  const failpoint = async name => {
    if (name === 'sync_page_written' && fail === 1 && ++written === 2) {
      fail = 2;
      throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
    }
  };
  const harness = await fixture(t, reader, { failpoint });
  let service = harness.open();
  const full = await completedFull(service);
  state.ids.push(...Array.from({ length: 12 }, (_, i) => 700 + i));
  fail = 1;
  await service.m.synchronize(full.id, { overlap: 0 });
  await until(() => fail === 2, 'failpoint');
  await delay(30);
  await service.stop();
  service = harness.open();
  await service.instance.start();
  const status = await synced(service, full.id);
  assert.equal(status.last.state, 'completed');
  const { rows } = await deltaRows(service, full.id, status.deltas[0].deltaId);
  assert.deepEqual(rows.map(row => row.messageId), Array.from({ length: 12 }, (_, i) => 711 - i));
  // Files the crash left behind are orphans, never evidence.
  const report = await service.m.report();
  assert.ok(report.reachable > 0);
});

test('storage exhaustion (ENOSPC) ends the delta, keeps the baseline and earlier deltas', async t => {
  const { reader, state } = topic();
  let free = 1e12;
  const service = (await fixture(t, reader, { freeBytes: async () => free })).open();
  const full = await completedFull(service);
  state.ids.push(800);
  free = 1024;
  await service.m.synchronize(full.id, { overlap: 0 });
  const status = await synced(service, full.id);
  assert.equal(status.last.state, 'failed');
  assert.equal(status.last.reason, 'storage_limit');
  assert.equal((await service.m.evidence(full.id, { page: 0 })).count, 23);
});

test('a full traversal takes precedence: a running delta is abandoned and completed deltas retire with their base', async t => {
  let hold = false;
  const { reader, state } = topic({ script: async (_n, input) => { while (hold && input.topicId && input.cursor === null) await delay(5); } });
  const service = (await fixture(t, reader)).open();
  const full = await completedFull(service);
  state.ids.push(1000);
  await service.m.synchronize(full.id, { overlap: 0 });
  const first = await synced(service, full.id);
  assert.equal(first.deltas.length, 1);
  // A delta waiting for its first page, then the owner retries (full traversal).
  state.ids.push(1001);
  hold = true;
  await service.m.synchronize(full.id, { overlap: 0 });
  const row = (await service.call({ id: full.id })).operation;
  assert.equal((await service.call(null, { id: row.id, runId: row.runId, action: 'retry' })).status, 200);
  hold = false;
  assert.equal((await service.m.synchronize(full.id)).refused, 'full_in_progress');
  await until(async () => (await service.call({ id: full.id })).operation.state === 'completed', 'new full');
  const status = await service.m.syncStatus(full.id);
  assert.equal(status.sync, null);
  assert.deepEqual(status.deltas, [], 'deltas of the old base are gone');
  const index = (await service.m.evidenceIndex(() => true))[0];
  assert.equal(index.count, 25);
  assert.equal(index.deltas, undefined);
  assert.equal(await service.m.deltaEvidence(full.id, { delta: first.deltas[0].deltaId }), null);
  // The next delta starts at the new traversal's newest post.
  state.ids.push(1002);
  const next = await service.m.synchronize(full.id, { overlap: 0 });
  await synced(service, full.id);
  const evidence = await service.m.deltaEvidence(full.id, { delta: next.delta });
  assert.equal(evidence.range.after, 1001);
  assert.equal(evidence.prev, null);
});

test('directories are full-only; incomplete operations cannot sync', async t => {
  const { reader } = topic();
  const service = (await fixture(t, reader)).open();
  const { operation } = await service.call(null, { action: 'start', origin: 'primary', key: randomUUID() });
  await until(async () => (await service.call({ id: operation.id })).operation.state === 'completed', 'directory');
  assert.deepEqual(await service.m.synchronize(operation.id), { refused: 'full_only' });
  assert.deepEqual(await service.m.synchronize(randomUUID()), { refused: 'not_found' });
});

test('autonomous sync is off by default and needs an approved scope when enabled', async t => {
  assert.equal(syncPolicy(undefined).mode, 'off');
  assert.equal(syncPolicy('every:0h').mode, 'off');
  assert.equal(syncPolicy('every:169h').mode, 'off');
  assert.equal(syncPolicy('always').mode, 'off');
  assert.equal(syncPolicy('every:6h').intervalMs, 6 * 3_600_000);
  let clock = Date.now();
  const { reader, state } = topic();
  const harness = await fixture(t, reader, { now: () => clock });
  let service = harness.open();
  const full = await completedFull(service);
  state.ids.push(1100);
  clock += 2 * 3_600_000;
  await delay(50);
  assert.equal((await service.m.syncStatus(full.id)).deltas.length, 0, 'off: nothing happens');
  await service.stop();
  service = harness.open({ sync: 'every:1h', syncScopes: () => false });
  await service.m.report();
  await delay(50);
  assert.equal((await service.m.syncStatus(full.id)).deltas.length, 0, 'enabled but not approved: nothing happens');
  await service.stop();
  service = harness.open({ sync: 'every:1h', syncScopes: scope => scope.topicId === topicId });
  await service.m.report();
  await service.instance.start();
  const status = await until(async () => { const value = await service.m.syncStatus(full.id); return value.deltas.length && value; }, 'autonomous delta');
  assert.equal(status.policy, 'enabled');
  // A week after the traversal, the schedule asks for a full traversal instead.
  clock += 8 * 24 * 3_600_000;
  // (A timer already set runs on real time; a restarted reader computes its schedule from the clock.)
  await service.stop();
  service = harness.open({ sync: 'every:1h', syncScopes: scope => scope.topicId === topicId });
  await service.instance.start();
  await until(async () => (await service.call({ id: full.id })).operation.runId !== full.runId, 'weekly full traversal');
});

test('a publication arriving below the time of the next request but above its ID cursor remains eligible', async t => {
  let inject = false;
  const {reader,state} = topic({script: (_n,input) => {
    if (inject && input.cursor) { state.ids.push(999); inject = false; }
  }});
  const service = (await fixture(t,reader)).open();
  const full = await completedFull(service);
  state.ids.push(200,201,202,203,204,205);
  inject = true;
  const first = await service.m.synchronize(full.id,{overlap:0});
  await synced(service,full.id);
  assert.equal((await deltaRows(service,full.id,first.delta)).evidence.range.through,205);
  const second = await service.m.synchronize(full.id,{overlap:0});
  await synced(service,full.id);
  assert.deepEqual((await deltaRows(service,full.id,second.delta)).rows.map(row=>row.messageId),[999]);
});

test('empty transport pages with a next cursor consume the traversal limit', async t => {
  let incremental=false;
  const {reader}=topic({script:(n)=>{
    if (incremental) return {state:'forum_page',forum:{channelId:'41',topicId,
      next:'i'+(10000-n)+'.'+'A'.repeat(43),posts:[]}};
  }});
  const service=(await fixture(t,reader,{limits:{deltaPages:3}})).open();
  const full=await completedFull(service);
  incremental=true;
  await service.m.synchronize(full.id);
  const status=await synced(service,full.id);
  assert.equal(status.last.needsFull,true);
  assert.equal(status.deltas.length,0);
});
