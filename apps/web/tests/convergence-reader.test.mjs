// Foundation III against the real reader: the published Foundation II-E inventory engine produces the evidence
// (its internal maintenance.evidence), and the importer indexes it. Synthetic topics and publications only.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { collectionImporter } from '../convergence/importer.mjs';
import { scopePage } from '../convergence/view.mjs';
import { localD1 } from '../convergence/testing/local-d1.mjs';
import { inventoryOperations } from '../telegram-mtproto/inventory-operations.mjs';

const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);

test('evidence from the reader is imported page by page and matches what the reader shows', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'rhea-convergence-'));
  let posts = 130;
  const reader = inventoryOperations({ file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 3), actor: 'owner-sub',
    ownerId: '990', forum: { channelId: '41' } }, async (_operation, input) => {
    const offset = input.cursor ? Number(/^o(\d+)\./.exec(input.cursor)[1]) : 0;
    const top = posts - offset;
    const ids = Array.from({ length: Math.max(0, Math.min(60, top)) }, (_, i) => top - i);
    return { state: 'forum_page', forum: { channelId: '41', topicId: 7, next: offset + ids.length < posts ? cursorAt(offset + ids.length) : null,
      posts: ids.map(id => ({ id: 1000 + id, kind: 'document', filename: 'Synthetic ' + id + '.mkv', sizeBytes: id })) } };
  }, { minDelay: 0 });
  t.after(async () => { await reader.stop(); await rm(folder, { recursive: true, force: true }); });
  const call = async (query, body) => {
    const url = new URL('http://reader.test/v1/operations');
    if (query) url.search = new URLSearchParams(query);
    const response = await reader.handle(new Request(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) } : undefined), url);
    return response.json();
  };
  const until = async id => {
    for (;;) {
      const { operation } = await call({ id });
      if (['completed', 'partial', 'failed'].includes(operation.state)) return operation;
      await delay(5);
    }
  };
  const { operation } = await call(null, { action: 'start', origin: 'primary', topicId: 7, key: crypto.randomUUID() });
  const done = await until(operation.id);
  assert.equal(done.state, 'completed');
  const local = localD1({ migrations: join(import.meta.dirname, '..', 'convergence', 'migrations'), queriesPerInvocation: 1000 });
  const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 };
  const importer = collectionImporter({ db: local.db, evidence: (id, input) => reader.maintenance.evidence(id, input), access: async () => true });
  const result = await importer.importScope({ operationId: operation.id, scope });
  assert.equal(result.outcome, 'published');
  assert.equal(result.pages, 3);
  const shown = [];
  for (let page = 0; page < done.pages; page++) shown.push(...(await call({ id: done.id, runId: done.runId, page: String(page) })).page.forum.posts.map(row => row.id));
  const indexed = (await scopePage(local.reader, scope)).items.map(item => item.messageId);
  const more = await scopePage(local.reader, scope, { after: indexed.at(-1) });
  assert.deepEqual([...indexed, ...more.items.map(item => item.messageId)], shown.toSorted((a, b) => a - b));
  // A retry that finds fewer publications: imported only once it completes; the missing ones become tombstones.
  posts = 120;
  await call(null, { id: done.id, runId: done.runId, action: 'retry' });
  const again = await until(done.id);
  assert.equal(again.state, 'completed');
  assert.equal((await importer.importScope({ operationId: done.id, scope })).outcome, 'published');
  const removed = await local.db.prepare('SELECT count(*) AS n FROM occurrence WHERE removed_run IS NOT NULL').first('n');
  assert.equal(removed, 10);
});
