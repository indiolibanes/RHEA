// Real process-kill tests for durable inventory operations. Each case runs the inventory module in a child
// process on a disposable directory, kills it with SIGKILL at a filesystem or lifecycle point, restarts a new
// process on the same directory and checks that the record is the last consistent checkpoint.
// Limits: SIGKILL ends the process, not the kernel; data in the page cache survives. Power loss and storage that
// ignores fsync are not exercised here (see docs/telegram-inventory-operations.md).
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { v2Snapshot } from './testing/v2-snapshot.mjs';

const here = import.meta.dirname;
const key = Buffer.alloc(32, 23);
const total = 8;
const offsetOf = cursor => cursor ? Number(/^o(\d+)\./.exec(cursor)[1]) : 0;

function reader(directory, env = {}) {
  const child = fork(join(here, 'testing', 'crash-child.mjs'), [], {
    execArgv: ['--import', join(here, 'testing', 'crash-failpoints.mjs')],
    env: { ...process.env, RHEA_DIR: directory, RHEA_CRASH_DIR: join(directory, 'inventory-operations-v1'),
      RHEA_POSTS: String(total), ...env },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const reads = [];
  const waiting = new Map();
  let serial = 0;
  let onHold;
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  const ready = new Promise((resolve, reject) => {
    child.on('message', message => {
      if (message.ready) resolve();
      if ('read' in message) reads.push(message.read);
      if (message.holding) onHold?.();
      if (message.reply) { waiting.get(message.reply)?.(message.value); waiting.delete(message.reply); }
    });
    exited.then(() => reject(new Error('reader exited before it was ready')));
  });
  const send = (query, body) => new Promise((resolve, reject) => {
    const id = ++serial;
    waiting.set(id, resolve);
    child.send({ id, query, body }, error => error && reject(error));
    exited.then(() => reject(new Error('reader exited')));
  });
  return {
    child, reads, exited, ready,
    held: new Promise(resolve => { onHold = resolve; }),
    start: () => send(undefined, { action: 'start', origin: 'primary', key: '11111111-2222-4333-8444-555555555555' }),
    get: async id => (await send({ id })).operation,
    command: async (operation, action) => send(undefined, { id: operation.id, runId: operation.runId, action }),
    page: (operation, page) => send({ id: operation.id, runId: operation.runId, page: String(page) }),
    release: () => child.send({ release: true }),
    kill: () => { child.kill('SIGKILL'); return exited; },
    stop: () => { child.kill('SIGTERM'); return exited; },
  };
}

const id = '11111111-2222-4333-8444-555555555555';
const stored = directory => v2Snapshot(directory, { encryptionKey: key, actor: 'crash-owner', ownerId: '990' }, id);
async function temporariesIn(directory) {
  const entries = await readdir(join(directory, 'inventory-operations-v1'), { recursive: true });
  return entries.filter(name => name.split('/').pop().startsWith('.'));
}
async function until(read, check, label) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (check(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for ' + label);
}
const rowsIn = record => record.pages.reduce((sum, page) => sum + page.forum.topics.length, 0);

// The committed checkpoint is self-consistent: the cursor points exactly past the rows it stores.
function assertCheckpoint(record) {
  assert.equal(record.version >= 1, true);
  if (record.state === 'completed') assert.equal(record.cursor, null);
  else if (!record.reconciling) assert.equal(offsetOf(record.cursor), rowsIn(record), 'cursor and committed rows agree');
}

async function finish(directory, label) {
  const process = reader(directory);
  try {
    await process.ready;
    let operation = await until(() => process.get(id), row => row && !['running', 'cancelling'].includes(row.state), label + ' restart');
    const recovered = await stored(directory);
    assertCheckpoint(recovered);
    const firstRead = () => process.reads[0];
    if (['interrupted', 'partial', 'paused'].includes(operation.state)) {
      assert.equal((await process.command(operation, 'resume')).status, 200);
    }
    if (operation.state !== 'cancelled') {
      operation = await until(() => process.get(id), row => row.state === 'completed', label + ' completion');
      if (process.reads.length) assert.equal(offsetOf(firstRead()), recovered.reconciling ? offsetOf(recovered.cursor) : rowsIn(recovered),
        'the restarted reader continues from the committed cursor');
      const ids = [];
      for (let page = 0; page < operation.pages; page++) ids.push(...(await process.page(operation, page)).page.forum.topics.map(row => row.id));
      assert.deepEqual(ids.toSorted((a, b) => a - b), Array.from({ length: total }, (_, i) => i + 1), 'each topic exactly once');
    }
    return { operation, recovered, reads: process.reads,
      temporaries: await temporariesIn(directory) };
  } finally {
    await process.stop();
  }
}

async function crashCase(t, env, drive) {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-crash-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = reader(directory, env);
  await first.ready;
  const started = await first.start();
  assert.equal(started.status, 200);
  if (drive) await drive(first, started.operation);
  const ended = await first.exited;
  assert.equal(ended.signal, 'SIGKILL', 'the first reader was killed, not stopped');
  return { directory, ...await finish(directory, env.RHEA_CRASH_AT ?? env.RHEA_READ_MODE) };
}

// Writes for 8 topics, 3 per page: #1 create, #2 running, #3 page 0, #4 running, #5 page 1, #6 running, #7 page 2.
for (const [point, committed] of [['temp_partial', false], ['before_fsync', false], ['before_rename', false],
  ['after_rename', true], ['before_dir_sync', true]]) {
  test('kill during the page 1 commit (' + point + ') recovers the ' + (committed ? 'new' : 'previous') + ' checkpoint', async t => {
    const { recovered, temporaries } = await crashCase(t, { RHEA_CRASH_AT: point + ':5' });
    assert.equal(recovered.pages.length, committed ? 2 : 1);
    if (!committed) assert.equal(recovered.reason, 'reader_restarted');
    assert.deepEqual(temporaries, [], 'the restarted reader removes the interrupted temporary file');
  });
}

for (const [point, committed] of [['temp_partial', false], ['after_rename', true]]) {
  test('kill during the completing write (' + point + ') never shows an unconfirmed completion', async t => {
    const { recovered } = await crashCase(t, { RHEA_CRASH_AT: point + ':7' });
    assert.equal(recovered.state, committed ? 'completed' : 'interrupted');
    assert.equal(recovered.coverage, committed ? 'verified' : 'partial');
  });
}

test('kill before reading a page leaves the page to read again', async t => {
  const { recovered } = await crashCase(t, { RHEA_CRASH_AT: 'read_start:2' });
  assert.equal(recovered.pages.length, 1);
});

test('kill after a page arrives but before it is persisted resumes from the previous cursor', async t => {
  const { recovered, reads } = await crashCase(t, { RHEA_CRASH_AT: 'page_received:2' });
  assert.equal(recovered.pages.length, 1);
  assert.equal(offsetOf(reads[0]), 3);
});

test('kill during a read resumes from the committed cursor', async t => {
  const { recovered } = await crashCase(t, { RHEA_READ_MODE: 'hold', RHEA_HOLD_READ: '2' }, async process => {
    await process.held;
    await process.kill();
  });
  assert.equal(recovered.pages.length, 1);
});

test('kill while a cancellation waits for the read finalizes it as cancelled without new reads', async t => {
  const { recovered, reads, operation } = await crashCase(t, { RHEA_READ_MODE: 'hold', RHEA_HOLD_READ: '2' }, async (process, started) => {
    await process.held;
    const running = await process.get(started.id);
    const cancelling = await process.command(running, 'cancel');
    assert.equal(cancelling.operation.state, 'cancelling');
    await process.kill();
  });
  assert.equal(operation.state, 'cancelled');
  assert.equal(recovered.state, 'cancelled');
  assert.equal(recovered.pages.length, 1, 'the committed page survives the cancellation');
  assert.deepEqual(reads, [], 'a cancelled operation is not read again');
});

test('kill during a Telegram wait keeps the absolute deadline and does not read early', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-crash-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = reader(directory, { RHEA_READ_MODE: 'rate_limited' });
  await first.ready;
  const { operation } = await first.start();
  const waiting = await until(() => first.get(operation.id), row => row?.state === 'waiting_telegram', 'waiting_telegram');
  await first.kill();
  const second = reader(directory);
  try {
    await second.ready;
    await new Promise(resolve => setTimeout(resolve, 600));
    const restored = await second.get(operation.id);
    assert.equal(restored.state, 'waiting_telegram');
    assert.equal(restored.waitUntil, waiting.waitUntil);
    assert.deepEqual(second.reads, [], 'no read before the Telegram deadline');
  } finally {
    await second.stop();
  }
});

for (const [point, committed] of [['before_rename', false], ['after_rename', true]]) {
  test('kill while an invalid cursor starts reconciliation (' + point + ') keeps confirmed pages', async t => {
    const { recovered } = await crashCase(t, { RHEA_READ_MODE: 'cursor_invalid', RHEA_CRASH_AT: point + ':5' });
    assert.equal(recovered.pages.length, 1, 'the confirmed page is still stored');
    assert.equal(Boolean(recovered.reconciling), committed);
  });
}

test('a suspended writer excludes two contenders and releases the volume on death', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-writers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = reader(directory, { RHEA_READ_MODE: 'hold', RHEA_HOLD_READ: '2' });
  t.after(() => first.stop());
  await first.ready;
  const { operation } = await first.start();
  await first.held;
  const before = await stored(directory);
  assert.equal(before.pages.length, 1);
  first.child.kill('SIGSTOP');
  const rejected = [reader(directory), reader(directory)];
  await Promise.all(rejected.map(other => assert.rejects(other.ready)));
  assert.deepEqual(await stored(directory), before);
  first.child.kill('SIGCONT');
  assert.equal((await first.get(operation.id)).version, before.version);
  await first.kill();
  const second = reader(directory, { RHEA_READ_MODE: 'hold', RHEA_HOLD_READ: '1' });
  t.after(() => second.stop());
  await second.ready;
  const resumed = await second.command(await second.get(operation.id), 'resume');
  assert.equal(resumed.status, 200);
  await second.held;
  second.release();
  const done = await until(() => second.get(operation.id), row => row.state === 'completed', 'completion by the new writer');
  const ids = [];
  for (let page = 0; page < done.pages; page++) ids.push(...(await second.page(done, page)).page.forum.topics.map(row => row.id));
  assert.deepEqual(ids.toSorted((a, b) => a - b), Array.from({ length: total }, (_, i) => i + 1));
});

test('writer contention cannot replace a checkpoint paused immediately before rename', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-commit-lock-'));
  const owner = reader(directory, { RHEA_HOLD_COMMIT: '1' });
  t.after(async () => { await owner.kill(); await rm(directory, { recursive: true, force: true }); });
  await owner.ready;
  const committing = owner.start();
  await owner.held;
  const others = [reader(directory), reader(directory)];
  await Promise.all(others.map(other => assert.rejects(other.ready)));
  assert.equal(await stored(directory), null);
  owner.release();
  assert.equal((await committing).operation.id, id);
  await until(() => owner.get(id), row => row.state === 'completed', 'committed result');
  assertCheckpoint(await stored(directory));
});

test('an uncertain directory sync fences the live instance until restart reloads the committed record', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-sync-error-'));
  const first = reader(directory, { RHEA_CRASH_AT: 'dir_sync_error' });
  t.after(async () => { await first.kill(); await rm(directory, { recursive: true, force: true }); });
  await first.ready;
  assert.equal((await first.start()).status, 503);
  assert.equal((await first.start()).status, 503);
  assert.equal((await stored(directory)).id, id);
  await assert.rejects(reader(directory).ready);
  await first.kill();
  const recovered = reader(directory);
  try {
    await recovered.ready;
    assert.equal((await recovered.get(id)).id, id);
  } finally {
    await recovered.stop();
  }
});
