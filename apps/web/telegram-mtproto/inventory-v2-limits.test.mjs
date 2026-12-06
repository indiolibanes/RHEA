// Checkpoint boundaries, the page limit, and rollback export at sizes around and beyond what v1 can hold.
// Synthetic publications: 60 per page, 90-byte filenames, 300-byte or 1 KiB captions, descending IDs.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { forumPageSize } from '../src/rhea/library/forum-contract.mjs';
import { inventoryOperations } from './inventory-operations.mjs';
import { legacyStore, projectedV1, v1Limits } from './inventory-legacy.mjs';

const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);
const offsetOf = cursor => cursor ? Number(/^o(\d+)\./.exec(cursor)[1]) : 0;

async function setup(t, sizes, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'rhea-v2-limits-'));
  const config = { file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 41), actor: 'owner-sub', ownerId: '990',
    key: 'a'.repeat(43), forum: { channelId: '41' } };
  // topicId -> { total, caption, per }
  const read = async (_operation, input) => {
    const { total, caption = 300, per = forumPageSize } = sizes[input.topicId];
    const offset = offsetOf(input.cursor);
    const top = total - offset;
    const ids = Array.from({ length: Math.max(0, Math.min(per, top)) }, (_, i) => top - i);
    return { state: 'forum_page', forum: { channelId: '41', topicId: input.topicId,
      next: offset + ids.length < total ? cursorAt(offset + ids.length) : null,
      posts: ids.map(id => ({ id: 1000 + id, kind: 'document', caption: 'C'.repeat(caption),
        filename: ('[Synthetic] Series - ' + String(id).padStart(5, '0') + ' [1080p]').padEnd(86, '_') + '.mkv',
        declaredSize: '1.4 GB', sizeBytes: 1_400_000_000 })) } };
  };
  const instance = inventoryOperations(config, read, { minDelay: 0, migration: 'off',
    limits: { storeBytes: 256 * 1024 * 1024, operationBytes: 64 * 1024 * 1024 }, ...options });
  t.after(async () => { await instance.stop(); await rm(folder, { recursive: true, force: true }); });
  const call = async (query, body) => {
    const url = new URL('http://reader.test/v1/operations');
    if (query) url.search = new URLSearchParams(query);
    const response = await instance.handle(new Request(url, body ? { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined), url);
    return { status: response.status, ...await response.json() };
  };
  const run = async topicId => {
    const { operation } = await call(null, { action: 'start', origin: 'primary', topicId, key: crypto.randomUUID() });
    for (;;) {
      const row = (await call({ id: operation.id })).operation;
      if (!['queued', 'running', 'waiting_connector'].includes(row.state)) return row;
      await delay(5);
    }
  };
  return { folder, config, instance, call, run, store: join(folder, 'inventory-operations-v1') };
}

test('pages on both sides of each checkpoint read back, and a resumed run continues across them', async t => {
  const boundaries = [63, 64, 65, 127, 128, 129];
  const sizes = Object.fromEntries(boundaries.map(pages => [pages, { total: pages, per: 1, caption: 10 }]));
  const s = await setup(t, sizes);
  for (const pages of boundaries) {
    const done = await s.run(pages);
    assert.equal(done.state, 'completed');
    assert.equal(done.pages, pages);
    const files = await readdir(join(s.store, 'v2', done.id, 'g1'));
    const checkpoints = files.filter(name => name.startsWith('k')).toSorted();
    assert.deepEqual(checkpoints, Array.from({ length: Math.floor(pages / 64) }, (_, i) => 'k' + String((i + 1) * 64).padStart(6, '0') + '.enc'));
    const ids = [];
    for (const page of [0, 62, 63, 64, 126, 127, 128].filter(page => page < pages)) {
      const reply = await s.call({ id: done.id, runId: done.runId, page: String(page) });
      assert.equal(reply.status, 200);
      ids.push(reply.page.forum.posts[0].id);
    }
    assert.deepEqual(ids, [0, 62, 63, 64, 126, 127, 128].filter(page => page < pages).map(page => 1000 + pages - page));
  }
});

test('the page limit stops a traversal as Partial without losing committed pages', async t => {
  const s = await setup(t, { 7: { total: 500, per: 1, caption: 10 } }, { limits: { pages: 70 } });
  const stopped = await s.run(7);
  assert.equal(stopped.state, 'partial');
  assert.equal(stopped.reason, 'page_limit');
  assert.equal(stopped.pages, 69);
  assert.deepEqual(stopped.actions.includes('resume'), false);
});

// Each size is its own topic. Exports that v1 cannot hold are refused and leave v2 untouched and writable.
const exportCases = [
  [1, 500, 300, true],
  [2, 5000, 300, true],
  [3, 7000, 300, true],
  [4, 10000, 300, false],
  [5, 50000, 300, false],
  [6, 5000, 1024, false],
];
test('rollback export succeeds while v1 can hold the result and is refused, without truncation, beyond it', async t => {
  const s = await setup(t, Object.fromEntries(exportCases.map(([topic, total, caption]) => [topic, { total, caption }])));
  for (const [topic, total, caption, fits] of exportCases) {
    const done = await s.run(topic);
    assert.equal(done.state, 'completed', topic + ': ' + done.reason);
    assert.equal(done.processed, total);
    const result = await s.instance.maintenance.exportLegacy(done.id);
    const label = total + ' rows, ' + caption + ' B captions';
    if (fits) {
      assert.equal(result.ok, true, label);
      assert.ok(result.bytes <= v1Limits.recordBytes);
      const record = JSON.parse(await legacyStore(s.config, s.store, done.id).read());
      assert.equal(record.pages.flatMap((_, index) => projectedV1(record, index).forum.posts).length, total, 'nothing truncated');
      assert.equal((await s.call({ id: done.id })).operation.storage.status, 'read_only');
    } else {
      assert.deepEqual(result, { ok: false, reason: 'record_bytes' }, label);
      const after = (await s.call({ id: done.id })).operation;
      assert.equal(after.storage.status, 'ok', 'v2 stays the writable copy');
      assert.ok(after.actions.includes('retry'));
      await assert.rejects(readFile(join(s.store, done.id + '.enc')), { code: 'ENOENT' });
    }
  }
});
