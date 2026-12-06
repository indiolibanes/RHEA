// Real process-kill tests for the segmented store (v2): SIGKILL at every write of a page transaction (segment,
// manifest node, checkpoint, root), during a v1 migration, during a consolidating retry and while retiring
// generations; and rival writers while a migration or a consolidation is suspended. Each case restarts a new
// process on the same disposable directory and checks the committed state, then lets it finish.
// Limits as in inventory-crash.test.mjs: SIGKILL ends the process, not the kernel or the device.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { v2Snapshot } from './testing/v2-snapshot.mjs';
import { legacyStore, summaryV1 } from './inventory-legacy.mjs';
import { accountBytes } from './inventory-store-v2.mjs';

const here = import.meta.dirname;
const key = Buffer.alloc(32, 23);
const config = { encryptionKey: key, actor: 'crash-owner', ownerId: '990' };
const id = '11111111-2222-4333-8444-555555555555';
const offsetOf = cursor => cursor ? Number(/^o(\d+)\./.exec(cursor)[1]) : 0;

function reader(directory, env = {}) {
  const child = fork(join(here, 'testing', 'crash-child.mjs'), [], {
    execArgv: ['--import', join(here, 'testing', 'crash-failpoints.mjs')],
    env: { ...process.env, RHEA_DIR: directory, RHEA_CRASH_DIR: join(directory, 'inventory-operations-v1'),
      RHEA_INVENTORY_MIGRATION: 'all', ...env },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const reads = [];
  const waiting = new Map();
  let serial = 0;
  let onHold;
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  const held = new Promise(resolve => { onHold = resolve; });
  const ready = new Promise((resolve, reject) => {
    child.on('message', message => {
      if (message.ready) resolve();
      if ('read' in message) reads.push(message.read);
      if (message.holding) onHold();
      if (message.reply) { waiting.get(message.reply)?.(message.value); waiting.delete(message.reply); }
    });
    exited.then(() => reject(new Error('reader exited before it was ready')));
  });
  ready.catch(() => {});
  const send = (query, body) => new Promise((resolve, reject) => {
    const serialId = ++serial;
    waiting.set(serialId, resolve);
    child.send({ id: serialId, query, body }, error => error && reject(error));
    exited.then(() => reject(new Error('reader exited')));
  });
  return {
    child, reads, exited, ready, held,
    start: () => send(undefined, { action: 'start', origin: 'primary', key: id }),
    get: async () => (await send({ id })).operation,
    command: async (operation, action) => send(undefined, { id: operation.id, runId: operation.runId, action }),
    page: (operation, page) => send({ id: operation.id, runId: operation.runId, page: String(page) }),
    release: () => child.send({ release: true }),
    kill: () => { child.kill('SIGKILL'); return exited; },
    stop: () => { child.kill('SIGTERM'); return exited; },
  };
}
async function until(read, check, label) {
  // Generous: CI runners are shared and these cases start several processes.
  for (let i = 0; i < 2000; i++) {
    const value = await read().catch(() => undefined);
    if (value && check(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for ' + label);
}
const stored = directory => v2Snapshot(directory, config, id);
const rowsIn = record => record.pages.reduce((sum, page) => sum + page.forum.topics.length, 0);
async function disk(directory) {
  const entries = await readdir(join(directory, 'inventory-operations-v1'), { recursive: true });
  return entries.map(entry => entry.split('/'));
}
async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rhea-crash-v2-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// Restarts on the directory, checks the committed state, finishes the inventory and checks every topic once.
async function finish(directory, total, env = {}) {
  // The first read is held, so the state on disk is the state the restart recovered.
  const process = reader(directory, { RHEA_POSTS: String(total), RHEA_READ_MODE: 'hold', RHEA_HOLD_READ: '1', ...env });
  try {
    await process.ready;
    // A queued run commits `running` and then blocks in its first read; other states write nothing after load.
    // Either way the directory is quiet before it is inspected.
    await Promise.race([process.held, new Promise(resolve => setTimeout(resolve, 500))]);
    const recovered = await stored(directory);
    const files = await disk(directory);
    if (recovered && !recovered.reconciling && recovered.state !== 'completed') {
      assert.equal(offsetOf(recovered.cursor), rowsIn(recovered), 'cursor and committed rows agree');
    }
    // No temporary files survive a restart.
    assert.deepEqual(files.filter(parts => parts.at(-1).startsWith('.')), [], 'no temporary files');
    // Unreferenced files may remain for inspection; every byte is either reachable from the root or an orphan.
    const usage = (await accountBytes(join(directory, 'inventory-operations-v1', 'v2'), new Map(recovered ? [[id, recovered]] : [])))
      .get(id) ?? { reachable: 0, orphan: 0, temporary: 0, retained: 0 };
    let onDisk = 0;
    for (const entry of await readdir(join(directory, 'inventory-operations-v1', 'v2'), { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) onDisk += (await stat(join(entry.parentPath, entry.name))).size;
    }
    assert.equal(usage.reachable + usage.orphan + usage.temporary + usage.retained, onDisk, 'every byte is accounted for');
    assert.equal(usage.temporary, 0);
    process.release();
    let operation = await until(() => process.get(), row => !['running', 'cancelling'].includes(row.state), 'restart');
    if (['interrupted', 'partial', 'paused'].includes(operation.state)) {
      assert.equal((await process.command(operation, operation.actions.includes('resume') ? 'resume' : 'retry')).status, 200);
    }
    operation = await until(() => process.get(), row => row.state === 'completed', 'completion');
    const ids = [];
    for (let page = 0; page < operation.pages; page++) ids.push(...(await process.page(operation, page)).page.forum.topics.map(row => row.id));
    assert.deepEqual(ids.toSorted((a, b) => a - b), Array.from({ length: total }, (_, i) => i + 1), 'each topic exactly once');
    return { operation, recovered, reads: process.reads };
  } finally {
    await process.stop();
  }
}

// Root writes for 8 topics, 3 per page: #1 create, #2 running, #3 page 0, #4 running, #5 page 1 ...
// File writes per page: segment and manifest node (#1 for page 0, #2 for page 1).
for (const kind of ['segment', 'manifest']) {
  for (const [point, nth] of [['temp_partial', 2], ['before_fsync', 2], ['before_rename', 2], ['after_rename', 2]]) {
    test('kill at ' + kind + ' ' + point + ' of page 1 keeps the committed page 0 only', async t => {
      const directory = await workspace(t);
      const first = reader(directory, { RHEA_POSTS: '8', RHEA_CRASH_KIND: kind, RHEA_CRASH_AT: point + ':' + nth });
      await first.ready;
      await first.start();
      assert.equal((await first.exited).signal, 'SIGKILL');
      const { recovered, reads } = await finish(directory, 8);
      assert.equal(recovered.pages.length, 1, 'page 1 was never committed');
      assert.equal(offsetOf(reads[0]), 3, 'reading resumes after page 0');
    });
  }
}

for (const [point, committed] of [['page_written:2', false], ['before_root:5', false], ['after_root:5', true]]) {
  test('kill at ' + point + ' commits page 1 only if the root was replaced', async t => {
    const directory = await workspace(t);
    const first = reader(directory, { RHEA_POSTS: '8', RHEA_CRASH_AT: point });
    await first.ready;
    await first.start();
    assert.equal((await first.exited).signal, 'SIGKILL');
    const { recovered } = await finish(directory, 8);
    assert.equal(recovered.pages.length, committed ? 2 : 1);
  });
}

for (const [point, committed] of [['temp_partial', false], ['before_rename', false], ['after_rename', false]]) {
  test('kill while writing the checkpoint of page 64 (' + point + ') resumes from page 63', async t => {
    const directory = await workspace(t);
    const first = reader(directory, { RHEA_POSTS: '70', RHEA_PER: '1', RHEA_CRASH_KIND: 'checkpoint', RHEA_CRASH_AT: point + ':1' });
    await first.ready;
    await first.start();
    assert.equal((await first.exited).signal, 'SIGKILL');
    const { recovered } = await finish(directory, 70, { RHEA_PER: '1' });
    assert.equal(recovered.pages.length, committed ? 64 : 63);
  });
}

async function seedV1(directory, total = 8, env = {}) {
  const seed = reader(directory, { RHEA_ENGINE: 'v1', RHEA_POSTS: String(total), ...env });
  await seed.ready;
  await seed.start();
  const done = await until(() => seed.get(), row => row.state === 'completed' || row.state === 'partial', 'v1 seed');
  await seed.stop();
  const bytes = await readFile(join(directory, 'inventory-operations-v1', id + '.enc'));
  const record = JSON.parse(await legacyStore(config, join(directory, 'inventory-operations-v1'), id).read());
  return { done, bytes, record };
}

// Migration writes generation pages, verifies them by reading back, then commits the root (root write #1).
for (const point of ['generation_page:2', 'migration_built:1', 'migration_verified:1', 'before_root:1', 'after_root:1']) {
  test('kill during a v1 migration (' + point + ') never loses or changes the v1 record', async t => {
    const directory = await workspace(t);
    const { bytes, record } = await seedV1(directory);
    const migrating = reader(directory, { RHEA_POSTS: '8', RHEA_CRASH_AT: point });
    assert.equal((await migrating.exited).signal, 'SIGKILL');
    assert.deepEqual(await readFile(join(directory, 'inventory-operations-v1', id + '.enc')), bytes);
    const after = reader(directory, { RHEA_POSTS: '8' });
    try {
      await after.ready;
      const operation = await after.get();
      const { view, storage, ...summary } = operation;
      assert.equal(storage.format, 2);
      assert.equal(storage.status, 'ok');
      assert.deepEqual(summary, JSON.parse(JSON.stringify(summaryV1(record))), 'the migrated summary is the v1 summary');
      const ids = [];
      for (let page = 0; page < operation.pages; page++) ids.push(...(await after.page(operation, page)).page.forum.topics.map(row => row.id));
      assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8]);
      assert.deepEqual(await readFile(join(directory, 'inventory-operations-v1', id + '.enc')), bytes);
      const generations = (await readdir(join(directory, 'inventory-operations-v1', 'v2', id))).filter(name => name.startsWith('g'));
      assert.ok(generations.includes('g' + storage.baseline));
      assert.ok(generations.every(name => Number(name.slice(1)) <= storage.baseline), 'an interrupted build keeps its number');
    } finally {
      await after.stop();
    }
  });
}

// A completed v2 inventory, then a retry that stops after page 0: baseline (complete) + candidate.
async function reconciling(directory) {
  const first = reader(directory, { RHEA_POSTS: '8' });
  await first.ready;
  await first.start();
  const completed = await until(() => first.get(), row => row.state === 'completed', 'first completion');
  await first.stop();
  const second = reader(directory, { RHEA_POSTS: '9', RHEA_READ_MODE: 'disconnect_cursor' });
  await second.ready;
  await second.command(await second.get(), 'retry');
  const partial = await until(() => second.get(), row => row.state === 'partial', 'partial retry');
  await second.stop();
  return { completed, partial };
}

for (const point of ['generation_page:1', 'consolidated:1', 'before_root:1', 'after_root:1', 'before_retire:1']) {
  test('kill during a consolidating retry (' + point + ') keeps one consistent result', async t => {
    const directory = await workspace(t);
    const { partial } = await reconciling(directory);
    const before = await stored(directory);
    const third = reader(directory, { RHEA_POSTS: '9', RHEA_CRASH_AT: point });
    await third.ready;
    third.command(partial, 'retry').catch(() => {});
    assert.equal((await third.exited).signal, 'SIGKILL');
    const recovered = await stored(directory);
    const swapped = recovered.runId !== before.runId;
    assert.equal(swapped, ['after_root:1', 'before_retire:1'].includes(point), 'the root swap is the commit point');
    if (!swapped) assert.deepEqual(recovered.pages, before.pages);
    else assert.deepEqual(recovered.pages.flatMap(page => page.forum.topics.map(row => row.id)).toSorted((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8], 'the consolidated baseline holds the confirmed result');
    await finish(directory, 9);
  });
}

for (const [label, prepare, point, total] of [
  ['a v1 migration', seedV1, 'migration_built', 8],
  ['a consolidating retry', reconciling, 'consolidated', 9],
]) {
  test('three rival writers are refused while ' + label + ' is suspended, and it completes after', async t => {
    const directory = await workspace(t);
    const { partial } = await prepare(directory);
    const owner = reader(directory, { RHEA_POSTS: '9', RHEA_HOLD_POINT: point });
    t.after(() => owner.kill());
    if (point === 'consolidated') {
      await owner.ready;
      owner.command(partial, 'retry').catch(() => {});
    }
    await owner.held;
    owner.child.kill('SIGSTOP');
    const rivals = [reader(directory), reader(directory), reader(directory)];
    await Promise.all(rivals.map(rival => assert.rejects(rival.ready)));
    owner.child.kill('SIGCONT');
    owner.release();
    await owner.ready;
    const operation = await until(() => owner.get(), row => row.storage.status === 'ok' &&
      (point !== 'consolidated' || row.runId !== partial.runId), 'owner finished');
    assert.equal(operation.storage.format, 2);
    await owner.stop();
    await finish(directory, total);
  });
}

// Failures before a rename change nothing on disk: the run stops as Partial and the writer keeps working.
// A failure at a directory sync after a rename is uncertain: the writer stops until a restart.
for (const [label, env] of [
  ['ENOSPC writing a segment', { RHEA_CRASH_KIND: 'segment', RHEA_FAIL_WRITE: 'ENOSPC:2' }],
  ['EIO writing a manifest node', { RHEA_CRASH_KIND: 'manifest', RHEA_FAIL_WRITE: 'EIO:2' }],
  ['EIO syncing a segment', { RHEA_CRASH_KIND: 'segment', RHEA_FAIL_FSYNC: '2' }],
]) {
  test(label + ' before its rename stops the run as Partial and keeps the writer', async t => {
    const directory = await workspace(t);
    const first = reader(directory, { RHEA_POSTS: '8', ...env });
    try {
      await first.ready;
      await first.start();
      const stopped = await until(() => first.get(), row => row.state === 'partial', 'partial');
      assert.equal(stopped.reason, 'storage_limit');
      assert.equal(stopped.pages, 1, 'page 0 stays committed');
      assert.equal((await first.command(stopped, 'retry')).status, 200, 'the writer still accepts work');
      await until(() => first.get(), row => row.state === 'completed', 'completion after retry');
    } finally {
      await first.stop();
    }
    await finish(directory, 8);
  });
}

test('an uncertain directory sync of a page fences the writer until restart', async t => {
  const directory = await workspace(t);
  const first = reader(directory, { RHEA_POSTS: '8', RHEA_CRASH_KIND: 'manifest', RHEA_CRASH_AT: 'dir_sync_error' });
  t.after(() => first.kill());
  await first.ready;
  await first.start();
  await until(async () => (await first.start().catch(() => ({ status: 0 }))).status === 503, Boolean, 'fenced writer');
  const committed = await stored(directory);
  assert.equal(committed.pages.length, 0, 'the page whose sync failed was never committed');
  await first.kill();
  const { recovered } = await finish(directory, 8);
  assert.equal(recovered.pages.length, 0);
});
