import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { inventoryOperations } from './inventory-operations.mjs';
import { mtprotoControl } from './control.mjs';

const cursor = 'page.' + 'a'.repeat(43);
const topics = (ids, next = null) => ({ state: 'forum_topics',
  forum: { channelId: '41', next, topics: ids.map(id => ({ id, title: 'Synthetic ' + id })) } });

async function fixture(t, read, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-inventory-'));
  const config = { file: join(directory, 'session.enc'), encryptionKey: Buffer.alloc(32, 19),
    actor: 'owner-sub', ownerId: '990', key: 'a'.repeat(43), forum: { channelId: '41' } };
  const instances = [];
  t.after(async () => {
    instances.forEach(instance => instance.stop());
    await rm(directory, { recursive: true, force: true });
  });
  const service = (reader = read, overrides) => {
    const operations = inventoryOperations({ ...config, ...overrides }, reader, { minDelay: 5, ...options });
    instances.push(operations);
    return operations;
  };
  return { directory, config, service };
}

async function request(operations, query, body) {
  const url = new URL('http://localhost/v1/operations');
  url.search = new URLSearchParams(query);
  const response = await operations.handle(new Request(url, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : undefined), url);
  return { status: response.status, ...await response.json() };
}
const start = (service, key = randomUUID(), scope = {}) => request(service, {}, { action: 'start', origin: 'primary', key, ...scope });
const command = (service, { id, runId }, action) => request(service, {}, { id, runId, action });
const get = async (service, id) => (await request(service, { id })).operation;
async function waitFor(service, id, state) {
  for (let i = 0; i < 400; ++i) {
    const row = await get(service, id);
    if (row?.state === state) return row;
    await delay(8);
  }
  assert.fail('Expected ' + state + ', got ' + (await get(service, id))?.state);
}

test('lost responses and concurrent tabs adopt one operation that continues without a poller', async t => {
  const seen = [];
  const { service, directory } = await fixture(t, async (_, { cursor: current }) => {
    seen.push(current);
    return current ? topics([2]) : topics([1], cursor);
  });
  const operations = service();
  const key = randomUUID();
  const [first, second, replay] = await Promise.all([start(operations, key), start(operations), start(operations, key)]);
  const { id, runId } = first.operation;
  assert.equal(second.operation.id, id);
  assert.equal(replay.operation.id, id);
  await delay(70);
  const completed = await waitFor(operations, id, 'completed');
  assert.equal(completed.processed, 2);
  assert.equal(completed.coverage, 'verified');
  assert.deepEqual(seen, [null, cursor]);
  // Every stored file (root, segments, manifest nodes) is sealed: no titles on disk.
  const stored = await readdir(join(directory, 'inventory-operations-v1', 'v2', id), { recursive: true, withFileTypes: true });
  const sealed = stored.filter(entry => entry.isFile());
  assert.ok(sealed.length >= 5, 'a root plus a segment and a manifest node per page');
  for (const file of sealed) assert.ok(!(await readFile(join(file.parentPath, file.name))).includes(Buffer.from('Synthetic')));
  const result = await request(operations, { id, runId, page: 1 });
  assert.equal(result.page.forum.topics[0].id, 2);
  assert.equal(result.page.forum.next, null);
  assert.equal((await request(operations, { id, runId: randomUUID(), page: 1 })).status, 409);
  assert.equal((await request(operations, { id, page: 99, runId })).status, 404);
  assert.equal((await command(operations, completed, 'cancel')).status, 409);
  assert.equal((await command(operations, completed, 'dismiss')).status, 200);
  assert.equal((await request(operations, {})).operations.length, 0);
  assert.equal((await request(operations, { id, runId, page: 0 })).status, 200);
});

test('recovery resumes at the last committed cursor after a reader restart', async t => {
  const { service } = await fixture(t, async (_, input, signal) => {
    if (!input.cursor) return topics([1], cursor);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const original = service();
  const { operation: { id } } = await start(original);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await get(original, id);
    if (state.pages === 1 && state.state === 'running') break;
    await delay(8);
  }
  assert.equal(state.pages, 1);
  original.stop();
  const restored = service(async (_, input) => {
    assert.equal(input.cursor, cursor);
    return topics([2]);
  });
  const interrupted = await waitFor(restored, id, 'interrupted');
  assert.equal(interrupted.coverage, 'partial');
  assert.equal((await command(restored, interrupted, 'resume')).status, 200);
  assert.equal((await waitFor(restored, id, 'completed')).processed, 2);
});

test('pause, resume and cancellation release an in-flight read and reject stale commands', async t => {
  let signals = [];
  const { service } = await fixture(t, async (_, _input, signal) => {
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const operations = service();
  const { operation } = await start(operations);
  await waitFor(operations, operation.id, 'running');
  assert.equal((await command(operations, operation, 'pause')).operation.state, 'paused');
  assert.equal(signals[0].aborted, true);
  await command(operations, operation, 'resume');
  await waitFor(operations, operation.id, 'running');
  assert.equal((await command(operations, operation, 'cancel')).operation.state, 'cancelling');
  await waitFor(operations, operation.id, 'cancelled');
  assert.equal(signals[1].aborted, true);
  const retry = await command(operations, operation, 'retry');
  assert.notEqual(retry.operation.runId, operation.runId);
  assert.equal((await command(operations, operation, 'cancel')).status, 409);
});

test('connector contention, timeout and FloodWait have distinct persisted outcomes', { timeout: 8000 }, async t => {
  let calls = 0;
  let retryAt;
  const { service } = await fixture(t, async () => {
    switch (++calls) {
      case 1: return { state: 'busy' };
      case 2: throw new Error('provider deadline');
      case 3:
        retryAt = Date.now() + 150;
        return { state: 'rate_limited', retryAt };
      default: return topics([]);
    }
  });
  const operations = service();
  const { operation } = await start(operations);
  assert.equal((await waitFor(operations, operation.id, 'waiting_connector')).reason, 'busy');
  const waitForReason = async () => {
    while ((await get(operations, operation.id)).reason !== 'connector_unavailable') await delay(8);
  };
  await waitForReason();
  const waiting = await waitFor(operations, operation.id, 'waiting_telegram');
  assert.equal(waiting.waitUntil, retryAt);
  await command(operations, waiting, 'pause');
  assert.equal((await command(operations, waiting, 'resume')).operation.waitUntil, retryAt);
  assert.equal(calls, 3);
  assert.equal((await waitFor(operations, operation.id, 'completed')).coverage, 'empty');
});

test('an invalid cursor reconciles without dropping confirmed pages during a partial traversal', async t => {
  let calls = 0;
  const { service } = await fixture(t, async () => {
    switch (++calls) {
      case 1: return topics([1], cursor);
      case 2: return { state: 'forum_cursor_invalid' };
      case 3: return { state: 'forum_unavailable' };
      default: return topics([2]);
    }
  });
  const operations = service();
  const { operation } = await start(operations);
  const partial = await waitFor(operations, operation.id, 'partial');
  assert.equal(partial.processed, 1);
  assert.equal(partial.coverage, 'partial');
  assert.equal((await request(operations, { id: partial.id, runId: partial.runId, page: 0 })).page.forum.topics[0].id, 1);
  await command(operations, partial, 'resume');
  const complete = await waitFor(operations, operation.id, 'completed');
  assert.equal(complete.processed, 1);
  // The replacement traversal supersedes the page read before the cursor failed.
  assert.equal(complete.pages, 1);
  assert.deepEqual((await request(operations, { id: complete.id, runId: complete.runId, page: 0 })).page.forum.topics.map(row => row.id), [2]);
});

test('the reader enforces owner and key before returning inventory or accepting cancellation', async t => {
  const { config } = await fixture(t);
  const handler = mtprotoControl(config, { read: async () => null }, () => assert.fail('Unexpected Telegram RPC'));
  const send = (sub, key, payload) => handler(new Request('http://localhost/v1/operations', {
    method: payload ? 'POST' : 'GET',
    headers: { 'X-Rhea-Access-Subject': sub, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    ...(payload && { body: JSON.stringify(payload) }),
  }));
  assert.equal((await send('another-sub', config.key)).status, 403);
  assert.equal((await send(config.actor, 'b'.repeat(43))).status, 403);
  assert.equal((await send('another-sub', config.key, { action: 'cancel', id: randomUUID(), runId: randomUUID() })).status, 403);
  assert.equal((await send(config.actor, config.key)).status, 200);
});

test('pagination, limits and changed scope prevent exposure of old results', async t => {
  const { service } = await fixture(t, async () => ({ state: 'not_allowed' }), { minDelay: 1000 });
  const operations = service();
  let first;
  for (let topicId = 1; topicId <= 21; topicId++) {
    const { operation } = await start(operations, randomUUID(), { topicId });
    first ??= operation;
  }
  const page = await request(operations, { module: 'telegram', state: 'queued' });
  assert.equal(page.operations.length, 20);
  assert.equal((await request(operations, { offset: page.next })).operations.length, 1);
  assert.equal((await request(operations, { id: '../session' })).status, 400);
  assert.equal((await start(operations, first.id, { topicId: 22 })).status, 409);
  for (let i = 22; i < 61; i++) await start(operations, first.id, { topicId: 1 });
  assert.equal((await start(operations, first.id, { topicId: 1 })).status, 429);
  operations.stop();
  const changed = service(undefined, { forum: { channelId: '53' } });
  assert.equal((await request(changed, { id: first.id })).status, 404);
  assert.equal((await request(changed, {})).operations.length, 0);
});

test('a completed reconciliation returns each observed record once, with its current data', async t => {
  const second = 'page.' + 'b'.repeat(43);
  let invalid = true;
  const { service } = await fixture(t, async (_, { cursor: current }) => {
    if (!current) return invalid ? topics([1, 2], cursor) : { state: 'forum_topics',
      forum: { channelId: '41', next: cursor, topics: [{ id: 1, title: 'Renamed 1' }, { id: 2, title: 'Synthetic 2' }] } };
    if (current === cursor && invalid) { invalid = false; return { state: 'forum_cursor_invalid' }; }
    if (current === cursor) return topics([3], second);
    return topics([2, 4]);
  });
  const operations = service();
  const { operation: { id } } = await start(operations);
  const reconciling = [];
  for (let i = 0; i < 400; i++) {
    const row = await get(operations, id);
    reconciling.push(row);
    if (row.state === 'completed') break;
    await delay(4);
  }
  const done = await waitFor(operations, id, 'completed');
  const rows = [];
  for (let page = 0; page < done.pages; page++) rows.push(...(await request(operations, { id, runId: done.runId, page })).page.forum.topics);
  assert.deepEqual(rows.map(row => row.id).toSorted(), [1, 2, 3, 4], 'no record is served twice');
  assert.equal(done.processed, rows.length, 'the summary counts what the pages return');
  assert.equal(rows.find(row => row.id === 1).title, 'Renamed 1', 'the replacement traversal supersedes old data');
});

test('a partial reconciliation keeps the confirmed pages and adds only records they lack', async t => {
  let calls = 0;
  const { service } = await fixture(t, async (_, { cursor: current }) => {
    calls++;
    if (!current) return calls === 1 ? topics([1, 2], cursor) : topics([1, 2, 5], cursor);
    if (calls === 2) return { state: 'forum_cursor_invalid' };
    return { state: 'not_allowed' };
  });
  const operations = service();
  const { operation: { id } } = await start(operations);
  const partial = await waitFor(operations, id, 'partial');
  const rows = [];
  for (let page = 0; page < partial.pages; page++) rows.push(...(await request(operations, { id, runId: partial.runId, page })).page.forum.topics);
  assert.deepEqual(rows.map(row => row.id).toSorted(), [1, 2, 5], 'old evidence kept, new record added once');
});

test('a retry keeps the confirmed result until its own traversal completes', async t => {
  let run = 0;
  const { service } = await fixture(t, async (_, { cursor: current }) => {
    if (!current) return topics([1, 2], cursor);
    if (run === 0) return topics([3]);
    if (run === 1) return { state: 'not_allowed' };
    return topics([2, 4]);
  });
  const operations = service();
  const { operation: { id } } = await start(operations);
  const rowsOf = async row => {
    const rows = [];
    for (let page = 0; page < row.pages; page++) rows.push(...(await request(operations, { id, runId: row.runId, page })).page.forum.topics.map(item => item.id));
    return rows.toSorted();
  };
  const completed = await waitFor(operations, id, 'completed');
  assert.deepEqual(await rowsOf(completed), [1, 2, 3]);
  // The refreshed traversal reads its first page and is then denied: the earlier complete result stays served.
  run = 1;
  const retried = (await command(operations, completed, 'retry')).operation;
  assert.notEqual(retried.runId, completed.runId);
  const stopped = await waitFor(operations, id, 'partial');
  assert.equal(stopped.coverage, 'blocked');
  assert.equal(stopped.prior.runId, completed.runId);
  assert.equal(stopped.prior.count, 3);
  assert.deepEqual(await rowsOf(stopped), [1, 2, 3], 'nothing confirmed was dropped by an unfinished retry');
  // A completed retry supersedes it: topic 3 is gone and topic 4 is new.
  run = 2;
  await command(operations, stopped, 'retry');
  const refreshed = await waitFor(operations, id, 'completed');
  assert.deepEqual(await rowsOf(refreshed), [1, 2, 4]);
  assert.equal(refreshed.processed, 3);
  assert.equal(refreshed.pages, 2);
});

test('an unreadable record is isolated, reported and never overwritten', async t => {
  const { writeFile } = await import('node:fs/promises');
  const { service, directory } = await fixture(t, async () => topics([1]));
  const first = service();
  const { operation: { id } } = await start(first);
  await waitFor(first, id, 'completed');
  first.stop();
  // A damaged envelope next to a valid one, and a record sealed with another key.
  const damaged = randomUUID();
  const foreign = randomUUID();
  const folder = join(directory, 'inventory-operations-v1');
  await writeFile(join(folder, damaged + '.enc'), Buffer.alloc(64, 7));
  const other = inventoryOperations({ file: join(directory, 'session.enc'), encryptionKey: Buffer.alloc(32, 99),
    actor: 'owner-sub', ownerId: '990', key: 'a'.repeat(43), forum: { channelId: '41' } }, async () => topics([1]), { minDelay: 5 });
  t.after(() => other.stop());
  await start(other, foreign);
  await waitFor(other, foreign, 'completed');
  other.stop();
  const before = await readFile(join(folder, damaged + '.enc'));
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = warn; });
  const restored = service();
  const list = await request(restored, {});
  assert.equal(list.status, 200, 'one unreadable record does not take the others down');
  assert.deepEqual(list.operations.map(row => row.id), [id]);
  assert.equal((await start(restored, damaged)).status, 409, 'its ID cannot be reused to overwrite it');
  assert.equal((await start(restored, foreign)).status, 409);
  assert.deepEqual(await readFile(join(folder, damaged + '.enc')), before);
  assert.ok(warnings.some(([message, detail]) => /inventory record unreadable/.test(message) && detail.id === damaged));
  assert.ok(warnings.every(args => !JSON.stringify(args).includes('Synthetic')));
});

test('racing commands resolve to one outcome and never act on a superseded run', async t => {
  let mode = 'page';
  const { service } = await fixture(t, async (_, { cursor: current }, signal) => {
    if (mode === 'flood') return { state: 'rate_limited', retryAt: Date.now() + 60_000, retryAfter: 60 };
    if (mode === 'hold') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return current ? topics([2]) : topics([1], cursor);
  });
  const operations = service();
  mode = 'hold';
  const { operation: { id } } = await start(operations);
  const running = await waitFor(operations, id, 'running');
  const paused = (await command(operations, running, 'pause')).operation;
  assert.equal(paused.state, 'paused');
  // Resume and cancel sent together: the writer applies one, then the other is checked against the new state.
  const [resume, cancel] = await Promise.all([command(operations, paused, 'resume'), command(operations, paused, 'cancel')]);
  assert.equal(resume.status, 200);
  assert.equal(cancel.status, 200);
  const stopped = await get(operations, id);
  assert.ok(['cancelling', 'cancelled'].includes(stopped.state));
  const cancelled = await waitFor(operations, id, 'cancelled');
  // Two retries from two tabs with the same run: one creates the new run, the other is stale.
  mode = 'flood';
  const retries = await Promise.all([command(operations, cancelled, 'retry'), command(operations, cancelled, 'retry')]);
  assert.deepEqual(retries.map(row => row.status).toSorted(), [200, 409]);
  const fresh = retries.find(row => row.status === 200).operation;
  // A command for the old run is refused, even one that the new run's state would allow.
  assert.equal((await command(operations, cancelled, 'pause')).status, 409);
  const waiting = await waitFor(operations, id, 'waiting_telegram');
  assert.equal(waiting.runId, fresh.runId);
  // Pausing during a Telegram wait, then resuming, keeps the Telegram deadline.
  const pausedWait = (await command(operations, waiting, 'pause')).operation;
  const resumed = (await command(operations, pausedWait, 'resume')).operation;
  assert.equal(resumed.state, 'waiting_telegram');
  assert.equal(resumed.waitUntil, waiting.waitUntil);
  // Dismiss hides the record from the list without deleting it.
  await command(operations, resumed, 'cancel');
  const final = await waitFor(operations, id, 'cancelled');
  assert.equal((await command(operations, final, 'dismiss')).status, 200);
  assert.equal((await request(operations, {})).operations.length, 0);
  assert.equal((await get(operations, id)).state, 'cancelled');
});
