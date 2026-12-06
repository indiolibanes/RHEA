// Validation of the collection index on Cloudflare's official local runtime (Miniflare / workerd's D1), as
// opposed to the node:sqlite stand-in. Run where Miniflare is installed (CI installs it in a scratch folder):
//   MINIFLARE_DIR=/tmp/miniflare node convergence/testing/miniflare-check.mjs
// Checks: migrations, constraints, batch rollback (the lease fence), the importer end to end, a replay, a stale
// writer, and the execution metadata D1 returns. It is local: not the remote, production D1.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectionImporter, scopeKey } from '../importer.mjs';

const require = createRequire(join(process.env.MINIFLARE_DIR ?? process.cwd(), 'package.json'));
const { Miniflare } = await import(pathToFileURL(require.resolve('miniflare')));
const version = JSON.parse(readFileSync(join(require.resolve('miniflare').split('/node_modules/miniflare/')[0], 'node_modules/miniflare/package.json'))).version;

const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response(null, { status: 404 }); } }',
  // The newest date the pinned local runtime supports; the D1 behaviour checked here does not depend on it.
  compatibilityDate: '2026-08-01', d1Databases: { RHEA_COLLECTION_INDEX_DB: 'rhea-collection-index-local' } });
const report = { miniflare: version, checks: {} };
try {
  const db = await mf.getD1Database('RHEA_COLLECTION_INDEX_DB');
  // Migrations, in order, statement by statement (comments removed; no statement contains a semicolon).
  const folder = join(import.meta.dirname, '..', 'migrations');
  for (const file of readdirSync(folder).filter(name => name.endsWith('.sql')).sort()) {
    const statements = readFileSync(join(folder, file), 'utf8').split('\n').filter(line => !line.trim().startsWith('--')).join('\n')
      .split(';').map(text => text.trim()).filter(Boolean);
    await db.batch(statements.map(sql => db.prepare(sql)));
    report.checks[file] = statements.length + ' statements';
  }
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()).results.map(row => row.name);
  for (const table of ['scope', 'import_run', 'staged_page', 'snapshot_item', 'occurrence', 'directory_topic', 'item_history',
    'import_event', 'work', 'topic_identity', 'occurrence_link', 'lease_fence', 'approved_scope', 'ingestion_job', 'budget_day']) {
    assert.ok(tables.includes(table), table);
  }
  report.checks.tables = tables.length;

  // Constraints: a scope key that does not match its columns, and a directory with a topic, are refused.
  await assert.rejects(db.prepare("INSERT INTO scope (scope_key, kind, origin, channel_id, topic_id) VALUES ('x', 'directory', 'primary', '41', NULL)").run());
  await assert.rejects(db.prepare("INSERT INTO scope (scope_key, kind, origin, channel_id, topic_id) VALUES ('directory:primary:41', 'directory', 'primary', '41', 7)").run());
  report.checks.constraints = 'refused';

  // Batch rollback: a failing fence statement undoes the statements before and after it.
  await db.prepare("INSERT INTO scope (scope_key, kind, origin, channel_id) VALUES ('directory:primary:41', 'directory', 'primary', '41')").run();
  await assert.rejects(db.batch([
    db.prepare("UPDATE scope SET available = 0 WHERE scope_key = 'directory:primary:41'"),
    db.prepare("INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM scope WHERE writer = 'nobody')"),
  ]), /lease_lost|CHECK/);
  assert.equal(await db.prepare("SELECT available FROM scope WHERE scope_key = 'directory:primary:41'").first('available'), 1);
  report.checks.batchRollback = 'rolled back';

  // The importer end to end with synthetic evidence, then a replay, then a stale writer.
  const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 };
  let watermark = { runId: crypto.randomUUID(), generation: 1, head: 'a'.repeat(64), completedAt: 1 };
  const rows = 130;
  const evidence = async (_id, { page = 0, watermark: pinned } = {}) => {
    if (pinned && pinned.runId !== watermark.runId) return { stale: true };
    const pages = Math.ceil(rows / 60);
    const ids = Array.from({ length: Math.min(60, rows - page * 60) }, (_, i) => page * 60 + i + 1);
    return { format: 'rhea-inventory-evidence-v2', scope: { origin: 'primary', channelId: '41', topicId: 7, kind: 'publications' },
      watermark, coverage: 'verified', count: rows, pages, page, next: page + 1 < pages ? page + 1 : null,
      occurrences: ids.map(id => ({ origin: 'primary', channelId: '41', topicId: 7, messageId: id, kind: 'document', filename: 'Synthetic ' + id + '.mkv', sizeBytes: id })) };
  };
  const metas = [];
  const metered = { prepare: sql => db.prepare(sql), batch: async statements => { const results = await db.batch(statements); metas.push(...results.map(r => r.meta)); return results; } };
  let clock = Date.now();
  const importer = writer => collectionImporter({ db: metered, evidence, access: async () => true, now: () => clock, writer });
  const published = await importer('A').importScope({ operationId: 'op', scope });
  assert.equal(published.outcome, 'published');
  assert.equal(await db.prepare('SELECT count(*) AS n FROM occurrence').first('n'), rows);
  assert.equal((await importer('A').importScope({ operationId: 'op', scope })).outcome, 'replayed');
  report.checks.importer = { published: published.outcome, rows, replay: 'replayed' };
  const meta = metas.find(item => item && 'rows_written' in item);
  assert.ok(meta, 'D1 returns rows_written in batch metadata');
  report.checks.metadata = { keys: Object.keys(meta).sort(), rowsWritten: metas.reduce((sum, item) => sum + (item?.rows_written ?? 0), 0),
    rowsRead: metas.reduce((sum, item) => sum + (item?.rows_read ?? 0), 0) };

  // A stale writer: A leases, B takes over after expiry and publishes; A's fenced batch changes nothing.
  watermark = { runId: crypto.randomUUID(), generation: 2, head: 'b'.repeat(64), completedAt: 2 };
  await db.prepare("UPDATE scope SET writer = 'A', writer_until = ?, lease_epoch = lease_epoch + 1 WHERE scope_key = ?").bind(clock + 1000, scopeKey(scope)).run();
  const epochA = await db.prepare('SELECT lease_epoch FROM scope WHERE scope_key = ?').bind(scopeKey(scope)).first('lease_epoch');
  clock += 5000;
  assert.equal((await importer('B').importScope({ operationId: 'op', scope })).outcome, 'published');
  const before = await db.prepare('SELECT published_run, available FROM scope WHERE scope_key = ?').bind(scopeKey(scope)).first();
  await assert.rejects(db.batch([
    db.prepare('INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND writer = ? AND lease_epoch = ?)').bind(scopeKey(scope), 'A', epochA),
    db.prepare('UPDATE scope SET available = 0 WHERE scope_key = ?').bind(scopeKey(scope)),
  ]), /lease_lost|CHECK/);
  assert.deepEqual(await db.prepare('SELECT published_run, available FROM scope WHERE scope_key = ?').bind(scopeKey(scope)).first(), before);
  report.checks.staleWriter = 'fenced';
  console.log(JSON.stringify(report));
} finally {
  await mf.dispose();
}
