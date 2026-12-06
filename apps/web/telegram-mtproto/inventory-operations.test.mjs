import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
  const saved = await readFile(join(directory, 'inventory-operations-v1', id + '.enc'));
  assert.ok(!saved.includes(Buffer.from('Synthetic')));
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
  assert.deepEqual((await request(operations, { id: complete.id, runId: complete.runId, page: 0 })).page.forum.topics, []);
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
