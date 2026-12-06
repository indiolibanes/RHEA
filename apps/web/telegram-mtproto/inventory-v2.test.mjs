// Segmented inventory storage (format v2): migration from v1, rollback export, generations, integrity and
// capacity. Synthetic data only. The v1 reader used here is the released module, frozen as a test fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { inventoryOperations } from './inventory-operations.mjs';
import { inventoryOperations as inventoryOperationsV1 } from './testing/inventory-operations-v1.mjs';
import { v2Codec } from './inventory-store-v2.mjs';

const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);
const offsetOf = cursor => cursor ? Number(/^o(\d+)\./.exec(cursor)[1]) : 0;

// A synthetic topic directory: `total()` topics, `per` per page. `script(n, input)` may replace the n-th answer.
function directory({ total = 8, per = 3, title = id => 'Synthetic ' + id, script } = {}) {
  const reads = [];
  const size = typeof total === 'function' ? total : () => total;
  const reader = async (_operation, input, signal) => {
    reads.push(input.cursor ?? null);
    const scripted = await script?.(reads.length, input, signal);
    if (scripted) return scripted;
    const offset = offsetOf(input.cursor);
    const ids = Array.from({ length: Math.max(0, Math.min(per, size() - offset)) }, (_, i) => offset + i + 1);
    return { state: 'forum_topics', forum: { channelId: input.scope === 'backup' ? '42' : '41', ...(input.scope && { scope: input.scope }),
      next: offset + per < size() ? cursorAt(offset + per) : null, topics: ids.map(id => ({ id, title: title(id) })) } };
  };
  return { reader, reads };
}
const hold = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'rhea-v2-'));
  const config = { file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 31), actor: 'owner-sub', ownerId: '990',
    key: 'a'.repeat(43), forum: { channelId: '41' }, backupForum: { channelId: '42' } };
  const running = new Set();
  t.after(async () => {
    for (const instance of running) await instance.stop();
    await rm(folder, { recursive: true, force: true });
  });
  const open = (factory, reader, options = {}) => {
    const instance = factory(config, reader, { minDelay: 2, ...options });
    running.add(instance);
    return {
      instance,
      async call(query, body) {
        const url = new URL('http://reader.test/v1/operations');
        if (query) url.search = new URLSearchParams(query);
        const response = await instance.handle(new Request(url, body ? { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined), url);
        return { status: response.status, ...await response.json() };
      },
      async stop() { running.delete(instance); await instance.stop(); },
    };
  };
  return {
    folder, config,
    store: join(folder, 'inventory-operations-v1'),
    v1: (reader, options) => open(inventoryOperationsV1, reader, options),
    // Migration is off unless authorized; these tests authorize it explicitly unless a case says otherwise.
    v2: (reader, options) => open(inventoryOperations, reader, { migration: 'all', ...options }),
  };
}
const start = (service, extra = {}) => service.call(null, { action: 'start', origin: 'primary', key: randomUUID(), ...extra });
const command = (service, { id, runId }, action) => service.call(null, { id, runId, action });
const get = async (service, id) => (await service.call({ id })).operation;
async function waitFor(service, id, check, label) {
  for (let i = 0; i < 600; i++) {
    const row = await get(service, id);
    if (typeof check === 'string' ? row?.state === check : check(row)) return row;
    await delay(5);
  }
  assert.fail('Timed out waiting for ' + (label ?? check));
}
async function pages(service, operation) {
  const result = [];
  for (let page = 0; page < operation.pages; page++) {
    const reply = await service.call({ id: operation.id, runId: operation.runId, page: String(page) });
    assert.equal(reply.status, 200, 'page ' + page);
    result.push(reply.page);
  }
  return result;
}
const idsIn = list => list.flatMap(page => (page.forum.topics ?? page.forum.posts).map(row => row.id));
const withoutStorage = ({ view, storage, ...rest }) => rest;
const v1File = (store, id) => join(store, id + '.enc');

test('v1 records of every shape migrate beside the original and read back identically', async t => {
  const f = await fixture(t);
  // v1 operations: a completed one and a retry in progress (partial, with a previously confirmed result).
  let mode = 'normal';
  const v1Reader = directory({ script: async (n, input, signal) => {
    if (mode === 'fail-second' && input.cursor) return { state: 'disconnected' };
    if (mode === 'hold' && input.cursor) return hold(signal);
  } });
  const v1 = f.v1(v1Reader.reader);
  const completed = (await start(v1)).operation;
  await waitFor(v1, completed.id, 'completed');
  const retried = (await start(v1, { origin: 'backup' })).operation;
  await waitFor(v1, retried.id, 'completed');
  mode = 'fail-second';
  await command(v1, await get(v1, retried.id), 'retry');
  await waitFor(v1, retried.id, 'partial');
  const expected = new Map();
  for (const id of [completed.id, retried.id]) {
    const operation = await get(v1, id);
    expected.set(id, { operation, pages: await pages(v1, operation) });
  }
  await v1.stop();
  const originals = new Map();
  for (const id of expected.keys()) originals.set(id, await readFile(v1File(f.store, id)));

  const v2Reader = directory();
  const v2 = f.v2(v2Reader.reader);
  for (const [id, before] of expected) {
    const after = await get(v2, id);
    assert.deepEqual(withoutStorage(after), before.operation, 'the summary is the v1 summary');
    assert.equal(after.storage.format, 2);
    assert.equal(after.storage.status, 'ok');
    assert.deepEqual(await pages(v2, after), before.pages, 'every page is the v1 page');
  }
  for (const [id, bytes] of originals) assert.deepEqual(await readFile(v1File(f.store, id)), bytes, 'the v1 file is not modified');
  // The migrated retry continues in v2: previously confirmed pages stay until its traversal completes.
  const partial = await get(v2, retried.id);
  assert.equal(partial.prior.count, 8);
  await command(v2, partial, 'resume');
  const done = await waitFor(v2, retried.id, 'completed');
  assert.deepEqual(idsIn(await pages(v2, done)).toSorted((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(done.processed, 8);
  for (const [id, bytes] of originals) assert.deepEqual(await readFile(v1File(f.store, id)), bytes);
});

test('a v1 run stopped mid-traversal migrates as interrupted and resumes from its v1 cursor', async t => {
  const f = await fixture(t);
  const v1 = f.v1(directory({ total: 12, script: async (n, input, signal) => n === 3 && hold(signal) }).reader);
  const { operation } = await start(v1);
  await waitFor(v1, operation.id, row => row.pages === 2 && row.state === 'running', 'two pages');
  await v1.stop();
  const original = await readFile(v1File(f.store, operation.id));
  const reader = directory({ total: 12 });
  const v2 = f.v2(reader.reader);
  const interrupted = await waitFor(v2, operation.id, 'interrupted');
  assert.equal(interrupted.reason, 'reader_restarted');
  assert.equal(interrupted.processed, 6);
  await command(v2, interrupted, 'resume');
  const done = await waitFor(v2, operation.id, 'completed');
  assert.equal(offsetOf(reader.reads[0]), 6, 'the first v2 read uses the v1 cursor');
  assert.deepEqual(idsIn(await pages(v2, done)), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.deepEqual(await readFile(v1File(f.store, operation.id)), original);
});

test('a v1 reconciliation after an invalid cursor migrates with its earlier pages as evidence', async t => {
  const f = await fixture(t);
  const v1 = f.v1(directory({ total: 9, script: async n => n === 2 ? { state: 'forum_cursor_invalid' } :
    n === 4 ? { state: 'disconnected' } : undefined }).reader);
  const { operation } = await start(v1);
  const partial = await waitFor(v1, operation.id, 'partial');
  const before = await pages(v1, partial);
  await v1.stop();
  const v2 = f.v2(directory({ total: 9 }).reader);
  const migrated = await get(v2, operation.id);
  assert.deepEqual(withoutStorage(migrated), partial);
  assert.ok(migrated.storage.baseline && migrated.storage.candidate, 'baseline and candidate generations');
  assert.equal(migrated.storage.confirmed, false, 'an interrupted traversal is evidence, not a confirmed result');
  assert.deepEqual(await pages(v2, migrated), before);
  await command(v2, migrated, 'resume');
  const done = await waitFor(v2, operation.id, 'completed');
  assert.deepEqual(idsIn(await pages(v2, done)), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('a v1 record that does not read back identically is refused and served read-only from v1', async t => {
  const f = await fixture(t);
  const v1 = f.v1(directory({ total: 9, script: async n => n === 2 && { state: 'disconnected' } }).reader);
  const { operation } = await start(v1);
  const partial = await waitFor(v1, operation.id, 'partial');
  await v1.stop();
  // A record whose cursor history does not match its pages (an inconsistent v1 checkpoint).
  const { legacyStore } = await import('./inventory-legacy.mjs');
  const store = legacyStore(f.config, f.store, operation.id);
  const record = JSON.parse(await store.read());
  await store.write(JSON.stringify({ ...record, seen: [...record.seen, cursorAt(99)] }));
  const bytes = await readFile(v1File(f.store, operation.id));
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = warn; });
  const v2 = f.v2(directory({ total: 9 }).reader);
  const served = await get(v2, operation.id);
  assert.equal(served.storage.status, 'migration_blocked');
  assert.equal(served.storage.format, 1);
  assert.deepEqual(served.actions, [], 'no writes while blocked');
  assert.equal(served.processed, partial.processed);
  assert.equal((await pages(v2, served)).length, 1, 'its pages stay readable');
  assert.equal((await command(v2, served, 'resume')).status, 409);
  assert.deepEqual(await readFile(v1File(f.store, operation.id)), bytes);
  assert.ok(!(await readdir(join(f.store, 'v2'))).includes(operation.id), 'no partial v2 build is left');
  assert.ok(warnings.some(([message]) => /migration refused/.test(message)));
  assert.ok(warnings.every(args => !JSON.stringify(args).includes('Synthetic') && !JSON.stringify(args).includes('AAAA')));
});

test('migration waits for space, removes a build that hit ENOSPC, and completes when space returns', async t => {
  const f = await fixture(t);
  const v1 = f.v1(directory().reader);
  const { operation } = await start(v1);
  const completed = await waitFor(v1, operation.id, 'completed');
  await v1.stop();
  const bytes = await readFile(v1File(f.store, operation.id));
  const full = f.v2(directory().reader, { freeBytes: async () => 1024 });
  const waiting = await get(full, operation.id);
  assert.equal(waiting.storage.status, 'migration_pending');
  assert.deepEqual(waiting.actions, []);
  await full.stop();
  // The volume fills up while the generation is being written.
  const nospace = f.v2(directory().reader, { failpoint: async name => {
    if (name === 'generation_page') throw Object.assign(new Error('Synthetic ENOSPC'), { code: 'ENOSPC' });
  } });
  assert.equal((await get(nospace, operation.id)).storage.status, 'migration_pending');
  await nospace.stop();
  assert.deepEqual(await readdir(join(f.store, 'v2')), [], 'the incomplete build was removed');
  const v2 = f.v2(directory().reader);
  const migrated = await get(v2, operation.id);
  assert.equal(migrated.storage.status, 'ok');
  assert.deepEqual(withoutStorage(migrated), completed);
  assert.deepEqual(await readFile(v1File(f.store, operation.id)), bytes);
});

test('rollback: an export is verified, makes v2 read-only, and v1 progress after it is migrated again', async t => {
  const f = await fixture(t);
  const v2 = f.v2(directory().reader);
  const { operation } = await start(v2);
  const completed = await waitFor(v2, operation.id, 'completed');
  const shown = await pages(v2, completed);
  const exported = await v2.instance.maintenance.exportLegacy(operation.id);
  assert.equal(exported.ok, true);
  const frozen = await get(v2, operation.id);
  assert.equal(frozen.storage.status, 'read_only');
  assert.deepEqual(frozen.actions, [], 'the two formats never both accept writes');
  await v2.stop();
  // The v1 reader (after a rollback) sees the same result and makes progress: a retry finds a ninth topic.
  let total = 8;
  const v1 = f.v1(directory({ total: () => total }).reader);
  const rolled = await get(v1, operation.id);
  assert.equal(rolled.processed, completed.processed);
  assert.deepEqual(await pages(v1, rolled), shown);
  total = 9;
  await command(v1, rolled, 'retry');
  const v1done = await waitFor(v1, operation.id, 'completed');
  const v1pages = await pages(v1, v1done);
  await v1.stop();
  // Rolling forward: the v1 record changed after the export, v2 made no progress since, so v1 is migrated again.
  const forward = f.v2(directory({ total: 9 }).reader);
  const migrated = await get(forward, operation.id);
  assert.equal(migrated.storage.status, 'ok');
  assert.deepEqual(withoutStorage(migrated), v1done);
  assert.deepEqual(await pages(forward, migrated), v1pages);
});

test('an export that is never used returns ownership to v2 on the next start', async t => {
  const f = await fixture(t);
  const v2 = f.v2(directory().reader);
  const { operation } = await start(v2);
  await waitFor(v2, operation.id, 'completed');
  assert.equal((await v2.instance.maintenance.exportLegacy(operation.id)).ok, true);
  await v2.stop();
  const again = f.v2(directory().reader);
  const resumed = await get(again, operation.id);
  assert.equal(resumed.storage.status, 'ok');
  assert.ok(resumed.actions.includes('retry'));
});

test('when both formats progressed after a migration, neither is discarded or written', async t => {
  const f = await fixture(t);
  const v1 = f.v1(directory().reader);
  const { operation } = await start(v1);
  await waitFor(v1, operation.id, 'completed');
  await v1.stop();
  let total = 8;
  const v2 = f.v2(directory({ total: () => total }).reader);
  total = 10;
  await command(v2, await get(v2, operation.id), 'retry');
  const v2done = await waitFor(v2, operation.id, row => row.state === 'completed' && row.processed === 10, 'v2 retry');
  await v2.stop();
  // A rollback without an export: the v1 reader still finds its original record and also progresses.
  const rollback = f.v1(directory({ total: 9 }).reader);
  await command(rollback, await get(rollback, operation.id), 'retry');
  await waitFor(rollback, operation.id, row => row.state === 'completed' && row.processed === 9, 'v1 retry');
  await rollback.stop();
  const v1bytes = await readFile(v1File(f.store, operation.id));
  const forward = f.v2(directory().reader);
  const blocked = await get(forward, operation.id);
  assert.equal(blocked.storage.status, 'migration_blocked');
  assert.equal(blocked.processed, v2done.processed, 'the v2 result is kept');
  assert.deepEqual(blocked.actions, []);
  assert.deepEqual(await readFile(v1File(f.store, operation.id)), v1bytes, 'the v1 result is kept');
});

test('the v1 and v2 readers exclude each other on the same volume', async t => {
  const f = await fixture(t);
  const v2 = f.v2(directory().reader);
  await start(v2);
  const v1 = f.v1(directory().reader);
  assert.equal((await v1.call({})).status, 503);
  await v1.stop();
  await v2.stop();
  const later = f.v1(directory().reader);
  assert.equal((await later.call({})).status, 200);
});

test('checkpoints bound the work of a resumed traversal and keep its loop check across restarts', async t => {
  const f = await fixture(t);
  // 1 topic per page, 200 pages: three checkpoints and a tail.
  const total = 200;
  const first = f.v2(directory({ total, per: 1, script: async (n, input, signal) => n === 131 && hold(signal) }).reader);
  const { operation } = await start(first);
  await waitFor(first, operation.id, row => row.pages === 130 && row.state === 'running', '130 pages');
  await first.stop();
  const generation = join(f.store, 'v2', operation.id, 'g1');
  const files = await readdir(generation);
  assert.deepEqual(files.filter(name => name.startsWith('k')), ['k000064.enc', 'k000128.enc']);
  // A cursor returned at page 10 (inside the first checkpoint) comes back: the traversal is not repeated.
  const reader = directory({ total, per: 1, script: async (n, input) => n === 2 && {
    state: 'forum_topics', forum: { channelId: '41', next: cursorAt(10), topics: [{ id: 132, title: 'Synthetic 132' }] } } });
  const second = f.v2(reader.reader);
  await command(second, await waitFor(second, operation.id, 'interrupted'), 'resume');
  const looped = await waitFor(second, operation.id, 'partial');
  assert.equal(looped.reason, 'forum_changed');
  assert.equal(looped.pages, 131);
  await second.stop();
  // A clean resume reads the rest; every topic once, pages from all blocks readable.
  const third = f.v2(directory({ total, per: 1 }).reader);
  await command(third, await get(third, operation.id), 'resume');
  const done = await waitFor(third, operation.id, 'completed');
  const all = await pages(third, done);
  assert.deepEqual(idsIn(all), Array.from({ length: total }, (_, i) => i + 1));
  assert.ok((await readdir(generation)).includes('k000192.enc'));
});

test('a stale page view is refused instead of mixing generations', async t => {
  const f = await fixture(t);
  let total = 6;
  const v2 = f.v2(directory({ total: () => total }).reader);
  const { operation } = await start(v2);
  const completed = await waitFor(v2, operation.id, 'completed');
  const query = { id: operation.id, runId: completed.runId, page: '0' };
  assert.equal((await v2.call({ ...query, view: completed.view })).status, 200);
  assert.equal((await v2.call({ ...query, view: 'b99' })).status, 409);
  assert.equal((await v2.call({ id: operation.id, view: completed.view })).status, 400, 'a view pins pages only');
  total = 7;
  await command(v2, completed, 'retry');
  const refreshed = await waitFor(v2, operation.id, 'completed');
  assert.notEqual(refreshed.view, completed.view);
  assert.equal((await v2.call({ ...query, runId: refreshed.runId, view: completed.view })).status, 409);
});

test('retries consolidate only when needed, retire old generations, and a crash before the swap changes nothing', async t => {
  const f = await fixture(t);
  let mode = 'normal';
  const reader = directory({ total: 9, script: async (n, input) => mode === 'fail' && input.cursor && { state: 'disconnected' } });
  const v2 = f.v2(reader.reader);
  const { operation } = await start(v2);
  const completed = await waitFor(v2, operation.id, 'completed');
  // A retry of a complete result reuses its generation: no copy.
  mode = 'fail';
  await command(v2, completed, 'retry');
  const partial = await waitFor(v2, operation.id, 'partial');
  assert.equal(partial.storage.baseline, completed.storage.baseline, 'the confirmed generation is pinned, not copied');
  const shown = await pages(v2, partial);
  await v2.stop();
  // A retry of baseline + candidate consolidates into a new generation; it is killed before the root swap.
  const crashing = f.v2(reader.reader, { failpoint: async name => {
    if (name === 'consolidated') throw Object.assign(new Error('Synthetic crash'), { code: 'EIO' });
  } });
  assert.equal((await command(crashing, await get(crashing, operation.id), 'retry')).status, 503);
  await crashing.stop();
  const reopened = f.v2(reader.reader);
  const same = await get(reopened, operation.id);
  assert.deepEqual(withoutStorage(same), withoutStorage(partial), 'the root before the swap is still the root');
  assert.deepEqual(await pages(reopened, same), shown);
  const folder = join(f.store, 'v2', operation.id);
  const live = [same.storage.baseline, same.storage.candidate].map(n => 'g' + n);
  const orphans = (await readdir(folder)).filter(name => name.startsWith('g') && !live.includes(name));
  assert.equal(orphans.length, 1, 'the unreferenced build stays for inspection');
  const report = await reopened.instance.maintenance.report();
  assert.ok(report.orphan > 0, 'and is counted');
  mode = 'normal';
  await command(reopened, same, 'retry');
  const done = await waitFor(reopened, operation.id, 'completed');
  assert.ok(!orphans.includes('g' + done.storage.baseline), 'a new generation never reuses an orphan number');
  assert.deepEqual(idsIn(await pages(reopened, done)), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual((await readdir(folder)).filter(name => name.startsWith('g')).toSorted(),
    [...orphans, 'g' + done.storage.baseline].toSorted(), 'superseded generations are removed after a valid swap');
  assert.deepEqual(await reopened.instance.maintenance.prune(), { removed: 0, refused: 'candidates_changed' });
  const review = await reopened.instance.maintenance.pruneCandidates();
  assert.ok(review.candidates.length > 0);
  assert.ok(review.candidates.every(row => row.path.startsWith(operation.id + '/' + orphans[0] + '/')), 'only the orphan build');
  assert.deepEqual(await reopened.instance.maintenance.prune({ token: 'stale' }), { removed: 0, refused: 'candidates_changed' });
  const pruned = await reopened.instance.maintenance.prune({ token: review.token });
  assert.equal(pruned.removed, review.bytes);
  assert.deepEqual((await readdir(folder)).filter(name => name.startsWith('g')), ['g' + done.storage.baseline]);
  assert.equal((await reopened.instance.maintenance.report()).orphan, 0);
  assert.deepEqual(idsIn(await pages(reopened, done)), [1, 2, 3, 4, 5, 6, 7, 8, 9], 'pruning kept the result');
});

// Tampering with sealed files: each case damages one operation; another operation on the same volume keeps working.
for (const [label, tamper, reason] of [
  ['two segments swapped', async ({ gen }) => {
    const [a, b] = [join(gen, 'p000001.enc'), join(gen, 'p000002.enc')];
    const bytes = await readFile(a);
    await copyFile(b, a);
    await writeFile(b, bytes);
  }],
  ['a segment from another operation', async ({ gen, other }) => copyFile(join(other, 'p000001.enc'), join(gen, 'p000001.enc'))],
  ['a manifest node re-sealed with valid keys (replay of another version)', async ({ gen, config, id }) => {
    const codec = v2Codec(config);
    const parts = [id, '41:primary:topics', 1, 2];
    const { value } = await codec.read(join(gen, 'm000002.enc'), 'manifest', parts, 256 * 1024);
    await codec.write(join(gen, 'm000002.enc'), 'manifest', parts, value, 256 * 1024);
  }],
  ['a manifest node in place of a segment (another record type)', async ({ gen }) => copyFile(join(gen, 'm000002.enc'), join(gen, 'p000002.enc'))],
  ['a duplicated manifest node at the next ordinal', async ({ gen }) => copyFile(join(gen, 'm000002.enc'), join(gen, 'm000003.enc'))],
  ['a truncated manifest node', async ({ gen }) => truncate(join(gen, 'm000002.enc'), 20)],
  ['a missing manifest node', async ({ gen }) => rm(join(gen, 'm000003.enc'))],
  ['a missing segment', async ({ gen }) => rm(join(gen, 'p000002.enc'))],
  ['a flipped byte in a segment', async ({ gen }) => {
    const bytes = await readFile(join(gen, 'p000002.enc'));
    bytes[bytes.length - 1] ^= 1;
    await writeFile(join(gen, 'p000002.enc'), bytes);
  }],
]) {
  test('integrity: ' + label + ' is detected and isolated', async t => {
    const f = await fixture(t);
    const v2 = f.v2(directory({ total: 9 }).reader);
    const damaged = (await start(v2)).operation;
    const healthy = (await start(v2, { origin: 'backup' })).operation;
    const done = await waitFor(v2, damaged.id, 'completed');
    await waitFor(v2, healthy.id, 'completed');
    await v2.stop();
    await tamper({ gen: join(f.store, 'v2', damaged.id, 'g1'), other: join(f.store, 'v2', healthy.id, 'g1'),
      config: f.config, id: damaged.id });
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args);
    t.after(() => { console.warn = warn; });
    const reopened = f.v2(directory({ total: 9 }).reader);
    const statuses = [];
    for (let page = 0; page < done.pages; page++) {
      statuses.push((await reopened.call({ id: damaged.id, runId: done.runId, page: String(page) })).status);
    }
    assert.ok(statuses.includes(503), 'the damaged page is not served');
    const after = await get(reopened, damaged.id);
    assert.equal(after.storage.status, 'integrity_failed');
    assert.deepEqual(after.actions, []);
    const other = await get(reopened, healthy.id);
    assert.equal(other.storage.status, 'ok');
    assert.deepEqual(idsIn(await pages(reopened, other)), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.ok(warnings.some(([message]) => /integrity check failed/.test(message)));
    assert.ok(warnings.every(args => !JSON.stringify(args).includes('Synthetic')));
    void reason;
  });
}

test('a root sealed with another key is isolated and its ID cannot be reused', async t => {
  const f = await fixture(t);
  const v2 = f.v2(directory().reader);
  const { operation } = await start(v2);
  await waitFor(v2, operation.id, 'completed');
  await v2.stop();
  const other = inventoryOperations({ ...f.config, encryptionKey: Buffer.alloc(32, 77) }, directory().reader, { minDelay: 2 });
  t.after(() => other.stop());
  const url = new URL('http://reader.test/v1/operations');
  const list = await (await other.handle(new Request(url), url)).json();
  assert.deepEqual(list.operations, []);
  const reuse = await other.handle(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'start', origin: 'primary', key: operation.id }) }), url);
  assert.equal(reuse.status, 409);
});

test('capacity: limits per operation and the free-space reserve stop a run as Partial with its pages kept', async t => {
  const f = await fixture(t);
  const small = f.v2(directory({ total: 30 }).reader, { limits: { operationBytes: 6 * 1024 } });
  const { operation } = await start(small);
  const stopped = await waitFor(small, operation.id, 'partial');
  assert.equal(stopped.reason, 'storage_limit');
  assert.ok(stopped.pages > 0);
  assert.equal(idsIn(await pages(small, stopped)).length, stopped.processed);
  await small.stop();
  let free = 64 * 1024 * 1024;
  const reserve = f.v2(directory({ total: 30 }).reader, { freeBytes: async () => free });
  const backup = (await start(reserve, { origin: 'backup' })).operation;
  await waitFor(reserve, backup.id, row => row.pages >= 1, 'first page');
  free = 8 * 1024 * 1024 + 100;
  const limited = await waitFor(reserve, backup.id, row => row.state === 'partial' || row.state === 'completed');
  assert.equal(limited.reason, 'storage_limit');
});

test('the maintenance report accounts for every byte and leaves unreferenced files for review', async t => {
  const f = await fixture(t);
  const v2 = f.v2(directory().reader);
  const { operation } = await start(v2);
  await waitFor(v2, operation.id, 'completed');
  await writeFile(join(f.store, 'v2', operation.id, 'unknown.bin'), Buffer.alloc(500));
  const report = await v2.instance.maintenance.report();
  assert.equal(report.orphan, 500);
  assert.equal(report.orphanFiles, 1);
  assert.ok(report.reachable > 0);
  let onDisk = 0;
  for (const entry of await readdir(join(f.store, 'v2'), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) onDisk += (await stat(join(entry.parentPath, entry.name))).size;
  }
  assert.equal(report.reachable + report.orphan + report.temporary + report.retained, onDisk);
  assert.equal((await stat(join(f.store, 'v2', operation.id, 'unknown.bin'))).size, 500, 'reported, not deleted');
});

// Reads every page of the confirmed evidence, pinned to the first page's watermark.
async function allEvidence(service, id) {
  const first = await service.instance.maintenance.evidence(id);
  if (!first) return null;
  const occurrences = [...first.occurrences];
  for (let page = first.next; page !== null;) {
    const next = await service.instance.maintenance.evidence(id, { page, watermark: first.watermark });
    assert.ok(!next.stale);
    occurrences.push(...next.occurrences);
    page = next.next;
  }
  return { ...first, occurrences };
}

test('evidence for the index comes only from a completed traversal, page by page, and stays during a retry', async t => {
  const f = await fixture(t);
  let mode = 'normal';
  let total = 6;
  const v2 = f.v2(directory({ total: () => total, script: async (n, input) => mode === 'fail' && input.cursor && { state: 'disconnected' } }).reader);
  const { operation } = await start(v2);
  assert.equal(await v2.instance.maintenance.evidence(operation.id), null, 'nothing before a completed traversal');
  const completed = await waitFor(v2, operation.id, 'completed');
  const first = await allEvidence(v2, operation.id);
  assert.equal(first.format, 'rhea-inventory-evidence-v2');
  assert.deepEqual(first.scope, { origin: 'primary', channelId: '41', kind: 'directory' });
  assert.equal(first.watermark.runId, completed.runId);
  assert.equal(first.pages, 2, 'one stored page per call');
  assert.equal(first.count, 6);
  assert.deepEqual(first.occurrences.map(row => row.topicId), [1, 2, 3, 4, 5, 6]);
  // A retry that stops early does not produce new evidence; the confirmed one stays.
  mode = 'fail';
  total = 5;
  await command(v2, completed, 'retry');
  await waitFor(v2, operation.id, 'partial');
  assert.deepEqual(await allEvidence(v2, operation.id), first);
  // A completed retry replaces it; topic 6 is absent from the new watermark (a tombstone for the index), and
  // a reader still paging through the old watermark is told it is stale instead of getting mixed pages.
  mode = 'normal';
  await command(v2, await get(v2, operation.id), 'retry');
  const refreshed = await waitFor(v2, operation.id, 'completed');
  const stale = await v2.instance.maintenance.evidence(operation.id, { page: 1, watermark: first.watermark });
  assert.equal(stale.stale, true);
  const second = await allEvidence(v2, operation.id);
  assert.equal(second.watermark.runId, refreshed.runId);
  const gone = first.occurrences.filter(row => !second.occurrences.some(other => other.topicId === row.topicId));
  assert.deepEqual(gone.map(row => row.topicId), [6]);
});

// Migration control: publishing the v2 reader is not an authorization to convert real records.
async function seededV1(f, count = 2) {
  const v1 = f.v1(directory({ script: async (n, input, signal) => input.scope === 'backup' && input.cursor && hold(signal) }).reader);
  const done = (await start(v1)).operation;
  await waitFor(v1, done.id, 'completed');
  const held = count > 1 ? (await start(v1, { origin: 'backup' })).operation : null;
  if (held) await waitFor(v1, held.id, row => row.state === 'running' && row.pages === 1, 'v1 mid-run');
  const before = new Map();
  for (const id of [done.id, held?.id].filter(Boolean)) before.set(id, { operation: await get(v1, id), pages: await pages(v1, await get(v1, id)) });
  await v1.stop();
  const bytes = new Map();
  for (const id of before.keys()) bytes.set(id, await readFile(v1File(f.store, id)));
  return { done, held, before, bytes };
}
async function listing(folder) {
  return (await readdir(folder, { recursive: true })).toSorted();
}

test('by default the v2 reader converts nothing, writes nothing, and serves v1 records read-only', async t => {
  const f = await fixture(t);
  const { done, held, before, bytes } = await seededV1(f);
  const files = await listing(f.store);
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = warn; });
  for (const migration of [undefined, 'off', 'not-a-mode']) {
    const v2 = f.v2(directory().reader, { migration });
    const completed = await get(v2, done.id);
    assert.equal(completed.storage.status, 'migration_not_authorized');
    assert.equal(completed.storage.format, 1);
    assert.deepEqual(completed.actions, []);
    const { actions, view, storage, ...rest } = completed;
    const { actions: _a, ...expected } = before.get(done.id).operation;
    assert.deepEqual(rest, expected, 'the v1 summary, field for field');
    assert.deepEqual(await pages(v2, completed), before.get(done.id).pages);
    // A run the v1 reader left running is shown as the v1 reader shows it after a restart, without a write.
    const stopped = await get(v2, held.id);
    assert.equal(stopped.state, 'interrupted');
    assert.equal(stopped.reason, 'reader_restarted');
    assert.equal((await command(v2, stopped, 'resume')).status, 409);
    assert.equal((await start(v2, { key: randomUUID() })).operation.id, done.id, 'the scope stays with its v1 record');
    await v2.stop();
    assert.deepEqual(await listing(f.store), files, 'nothing was created, changed or removed');
    for (const [id, original] of bytes) assert.deepEqual(await readFile(v1File(f.store, id)), original);
  }
  assert.ok(warnings.some(([message]) => /setting not understood/.test(message)));
  const report = warnings.find(([message]) => /not migrated/.test(message))[1];
  assert.equal(report.v1Records, 2);
  assert.equal(report.pending, 2);
  assert.ok(warnings.every(args => !JSON.stringify(args).includes('Synthetic') && !JSON.stringify(args).includes('AAAA')));
});

test('preflight reports what a migration needs without writing, and listed IDs migrate one at a time', async t => {
  const f = await fixture(t);
  const { done, held, bytes } = await seededV1(f);
  const files = await listing(f.store);
  const inspect = f.v2(directory().reader, { migration: 'off' });
  const report = await inspect.instance.maintenance.preflight();
  assert.equal(report.migration, 'off');
  assert.equal(report.totals.v1Records, 2);
  assert.equal(report.totals.readable, 2);
  assert.equal(report.totals.unreadable, 0);
  assert.equal(report.totals.completed, 1);
  assert.equal(report.totals.willBeInterrupted, 1);
  assert.equal(report.totals.fits, true);
  assert.ok(report.totals.estimatedBytes >= report.totals.v1Bytes);
  assert.deepEqual(report.operations.map(row => row.status), ['pending', 'pending']);
  assert.ok(!JSON.stringify(report).includes('Synthetic'), 'counts and IDs only');
  await inspect.stop();
  assert.deepEqual(await listing(f.store), files);
  // Authorize one operation.
  const one = f.v2(directory().reader, { migration: done.id });
  assert.equal((await get(one, done.id)).storage.status, 'ok');
  assert.equal((await get(one, held.id)).storage.status, 'migration_not_authorized');
  const after = await one.instance.maintenance.preflight();
  assert.deepEqual(Object.fromEntries(after.operations.map(row => [row.id, row.status])), { [done.id]: 'migrated', [held.id]: 'pending' });
  await one.stop();
  // Turning migration off again keeps the migrated operation in v2 and the other in v1.
  const again = f.v2(directory().reader, { migration: 'off' });
  assert.equal((await get(again, done.id)).storage.status, 'ok');
  assert.equal((await get(again, held.id)).storage.status, 'migration_not_authorized');
  for (const [id, original] of bytes) assert.deepEqual(await readFile(v1File(f.store, id)), original);
});

test('a v1 key that does not match is reported as unreadable, never migrated or overwritten', async t => {
  const f = await fixture(t);
  const { done, bytes } = await seededV1(f, 1);
  const other = inventoryOperations({ ...f.config, encryptionKey: Buffer.alloc(32, 9) }, directory().reader, { minDelay: 2, migration: 'all' });
  t.after(() => other.stop());
  const report = await other.maintenance.preflight();
  assert.equal(report.totals.unreadable, 1);
  assert.equal(report.operations[0].reason, 'authentication');
  assert.deepEqual(await readFile(v1File(f.store, done.id)), bytes.get(done.id));
  assert.ok(!(await readdir(f.store)).includes('v2'));
});

test('operations sealed for another Access subject or Telegram owner are not readable', async t => {
  const f = await fixture(t);
  const v2 = f.v2(directory().reader);
  const { operation } = await start(v2);
  await waitFor(v2, operation.id, 'completed');
  await v2.stop();
  for (const change of [{ actor: 'other-sub' }, { ownerId: '991' }]) {
    const other = inventoryOperations({ ...f.config, ...change }, directory().reader, { minDelay: 2 });
    const url = new URL('http://reader.test/v1/operations?id=' + operation.id);
    assert.equal((await other.handle(new Request(url), url)).status, 404, JSON.stringify(change));
    await other.stop();
  }
});

test('a consolidating retry that does not fit is refused before writing anything', async t => {
  const f = await fixture(t);
  let mode = 'normal';
  const reader = directory({ total: 30, script: async (n, input) => mode === 'fail' && input.cursor && { state: 'disconnected' } });
  let free = 64 * 1024 * 1024;
  const v2 = f.v2(reader.reader, { freeBytes: async () => free });
  const { operation } = await start(v2);
  const completed = await waitFor(v2, operation.id, 'completed');
  mode = 'fail';
  await command(v2, completed, 'retry');
  const partial = await waitFor(v2, operation.id, 'partial');
  const files = await listing(join(f.store, 'v2'));
  free = 8 * 1024 * 1024 + 1024;
  const refused = await command(v2, partial, 'retry');
  assert.equal(refused.status, 409);
  assert.equal(refused.error, 'capacity');
  assert.deepEqual(withoutStorage(await get(v2, operation.id)), withoutStorage(partial), 'the result is unchanged');
  assert.deepEqual(await listing(join(f.store, 'v2')), files, 'nothing was written');
});
