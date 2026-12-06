// Validation of the collection index on Cloudflare's official local runtime (Miniflare / workerd's D1), as
// opposed to the node:sqlite stand-in. Run where Miniflare is installed (CI installs it in a scratch folder):
//   MINIFLARE_DIR=/tmp/miniflare node convergence/testing/miniflare-check.mjs
// Checks: migrations, constraints, batch rollback (the lease fence), the importer end to end, a replay, a stale
// writer, and the execution metadata D1 returns. It is local: not the remote, production D1.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { meteredDb, ingestionEngine } from '../ingestion.mjs';
import { pilotTick } from '../worker/pilot.mjs';
import { collectionImporter, scopeKey } from '../importer.mjs';

const require = createRequire(join(process.env.MINIFLARE_DIR ?? process.cwd(), 'package.json'));
const { Miniflare } = await import(pathToFileURL(require.resolve('miniflare')));
const version = JSON.parse(readFileSync(join(require.resolve('miniflare').split('/node_modules/miniflare/')[0], 'node_modules/miniflare/package.json'))).version;

const ownerTag = createHash('sha256').update('rhea-evidence-owner:synthetic-operator').digest('hex');
const mf = new Miniflare({ workers: [
  { name: 'operator', modules: true, compatibilityDate: '2026-08-01',
    script: 'export default {fetch() { return new Response(null, { status: 404 }); }}',
    serviceBindings: { PILOT: { name: 'importer', entrypoint: 'PilotOperator' } } },
  { name: 'importer', modules: true, compatibilityDate: '2026-08-01', modulesRoot: join(import.meta.dirname, '..'),
    scriptPath: join(import.meta.dirname, '../worker/entry.mjs'),
    d1Databases: { RHEA_COLLECTION_INDEX_DB: 'rhea-collection-index-local' },
    bindings: { RHEA_CONVERGENCE_OWNER: 'synthetic-operator', RHEA_CONVERGENCE_SCHEDULE: 'disabled', RHEA_CONVERGENCE_PILOT: 'enabled',
      RHEA_CONVERGENCE_DAILY_ROWS: '5000', RHEA_EVIDENCE_GATEWAY_ORIGIN: 'https://fixture.example', RHEA_EVIDENCE_GATEWAY_KEY: 's'.repeat(43),
      RHEA_EVIDENCE_ACCESS_CLIENT_ID: 'fixture', RHEA_EVIDENCE_ACCESS_CLIENT_SECRET: 'fixture' },
    outboundService: 'fixture' },
  { name: 'fixture', modules: true, compatibilityDate: '2026-08-01',
    script: `export default { fetch(req) {
      if (req.url !== 'https://fixture.example/v1/evidence' || !req.headers.has('X-Rhea-Evidence-Signature')) return new Response(null,{status:403});
      return Response.json({contract:'rhea-evidence-gateway-v1',operations:[]},{headers:{'X-Rhea-Evidence-Owner':'${ownerTag}'}});
    } } ` }
] });
const report = { miniflare: version, checks: {} };
try {
  const db = await mf.getD1Database('RHEA_COLLECTION_INDEX_DB', 'importer');
  // Migrations, in order, statement by statement (comments removed; no statement contains a semicolon).
  const folder = join(import.meta.dirname, '..', 'migrations');
  for (const file of readdirSync(folder).filter(name => name.endsWith('.sql')).sort()) {
    const statements = readFileSync(join(folder, file), 'utf8').split('\n').filter(line => !line.trim().startsWith('--')).join('\n')
      .split(/;(?!\s*END;)/i).map(text => text.trim()).filter(Boolean);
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
  const meter = meteredDb(db);
  const metered = meter.db;
  let clock = Date.now();
  const importer = writer => collectionImporter({ db: metered, evidence, access: async () => true, now: () => clock, writer });
  const published = await importer('A').importScope({ operationId: 'op', scope });
  assert.equal(published.outcome, 'published');
  assert.equal(await db.prepare('SELECT count(*) AS n FROM occurrence').first('n'), rows);
  const firstFill = { ...meter.totals };
  assert.equal(firstFill.measuredStatements, firstFill.statements);
  assert.ok(firstFill.statements > firstFill.queries);
  assert.equal((await importer('A').importScope({ operationId: 'op', scope })).outcome, 'replayed');
  report.checks.importer = { published: published.outcome, rows, replay: 'replayed' };
  assert.ok(firstFill.reported && firstFill.rowsRead > 0);
  const replayWrites = meter.totals.rowsWritten - firstFill.rowsWritten;
  assert.ok(replayWrites > 0);
  report.checks.metadata = { firstFill, replayWrites, replayReads: meter.totals.rowsRead - firstFill.rowsRead };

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
  // Exercise the same operator entry logic with the actual workerd D1 implementation.
  const key = scopeKey(scope);
  const permit = crypto.randomUUID();
  const owner = 'synthetic-operator';
  await db.prepare('INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, ?, ?)').bind(key, clock, owner).run();
  watermark = { ...watermark, generation: 3, runId: crypto.randomUUID() };
  await db.prepare('INSERT INTO pilot_permit (permit_id, scope_key, operator, expires_at, operation_id, run_key) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(permit, key, owner, clock + 1000, 'op', [key, watermark.runId, 3, watermark.head].join('|')).run();
  const gateway = { evidence, access: async () => true, discover: async () => [
    { operationId: 'op', scope, watermark, coverage: 'verified', count: rows, pages: 3 }] };
  const env = { RHEA_CONVERGENCE_OWNER: owner, RHEA_CONVERGENCE_PILOT: 'enabled', RHEA_CONVERGENCE_SCHEDULE: 'disabled',
    RHEA_CONVERGENCE_DAILY_ROWS: '5000', RHEA_COLLECTION_INDEX_DB: db };
  const options = { now: () => clock, engine: (_, target) => ingestionEngine({ db, owner, ...target, gateway, now: () => clock }) };
  assert.deepEqual(await pilotTick(env, permit, options), { units: 1 });
  await assert.rejects(pilotTick(env, permit, options));
  assert.equal(await db.prepare('SELECT max(pages_staged) AS n FROM import_run WHERE generation = 3').first('n'), 1);
  report.checks.pilot = 'one staged page, permit consumed once';
  const rpcPermit = crypto.randomUUID();
  await db.prepare('INSERT INTO pilot_permit (permit_id,scope_key,operator,operation_id,run_key,expires_at) VALUES (?,?,?,?,?,?)')
    .bind(rpcPermit, key, owner, 'no-offer', 'no-matching-run', Date.now() + 60_000).run();
  const operator = await mf.getBindings('operator');
  const rpc = await operator.PILOT.tick(rpcPermit);
  assert.equal(await rpc.units, 0);
  const rpcD1 = await rpc.d1;
  assert.equal(rpcD1.statements, 6);
  assert.equal(rpcD1.measuredStatements, rpcD1.statements);
  assert.equal(rpcD1.rowsWritten, 2); // Permit claim and outcome, even without an importer unit.
  assert.ok(rpcD1.rowsRead > 0);
  await assert.rejects(async () => await operator.PILOT.tick(rpcPermit), /Permit unavailable/);
  assert.equal((await (await mf.getWorker('importer')).fetch('https://fixture.invalid/')).status, 404);
  report.checks.rpc = 'private named entrypoint accepted one permit; HTTP refused';
  report.checks.rpcD1 = rpcD1;

  // Foundation III-F: deltas on workerd's D1, with D1's own rows_read/rows_written. A delta's cost must not grow
  // with the scope it extends; a replay writes only the lease.
  const { deltaBench } = await import('./delta-bench.mjs');
  report.checks.deltaBench = {};
  for (const [base, topicId] of [[500, 21], [5000, 22]]) {
    const results = await deltaBench(db, { base, topicId });
    for (const item of results.filter(entry => /^(delta|revisions)/.test(entry.label))) assert.equal(item.outcome, 'published', item.label);
    assert.equal(results.find(entry => entry.label === 'replay').outcome, 'replayed');
    assert.ok(results.every(entry => entry.rowsRead !== null), 'workerd reports rows_read for every statement');
    report.checks.deltaBench[base] = results.map(({ label, outcome, statements, rowsRead, rowsWritten }) => ({ label, outcome, statements, rowsRead, rowsWritten }));
  }
  // Where a layered page's reads go, statement by statement and for each side of the merge (diagnostic).
  const recorded = [];
  const recording = {
    prepare: sql => {
      const wrap = statement => ({ bind: (...values) => wrap(statement.bind(...values)),
        first: async column => { const result = await statement.all(); recorded.push([sql.replace(/\s+/g, ' ').slice(0, 60), result.meta.rows_read]);
          const row = result.results[0]; return row ? (column === undefined ? row : row[column]) : null; },
        all: async () => { const result = await statement.all(); recorded.push([sql.replace(/\s+/g, ' ').slice(0, 60), result.meta.rows_read]); return result; } });
      return wrap(db.prepare(sql));
    },
  };
  const { scopePage: page } = await import('../view.mjs');
  await page(recording, { kind: 'publications', origin: 'primary', channelId: '41', topicId: 22 });
  const run = await db.prepare('SELECT published_run, published_seq FROM scope WHERE topic_id = 22').first();
  const parts = {
    snapshotSide: `SELECT i.item_id FROM snapshot_item i WHERE i.run_key = ?1 AND i.item_id > 0 ORDER BY i.item_id LIMIT 101`,
    layerSeek: `SELECT d.item_id, d.filename FROM delta_item d INDEXED BY delta_item_order WHERE d.run_key = ?1 AND d.item_id > 0 ORDER BY d.item_id LIMIT 101`,
    layerJoin: `SELECT d.item_id, d.filename FROM delta_item d INDEXED BY delta_item_order CROSS JOIN delta_layer l ON l.delta_id = d.delta_id
      WHERE d.run_key = ?1 AND d.item_id > 0 AND l.status = 'published' AND l.seq <= ?2 ORDER BY d.item_id LIMIT 101`,
    windowOnly: `SELECT item_id FROM (SELECT item_id, row_number() OVER (PARTITION BY item_id ORDER BY 0) AS pick FROM (SELECT item_id FROM snapshot_item
      WHERE run_key = ?1 AND item_id > 0 ORDER BY item_id LIMIT 202)) WHERE pick = 1 ORDER BY item_id LIMIT 101`,
  };
  report.checks.viewReads = { statements: recorded, parts: {} };
  for (const [name, sql] of Object.entries(parts)) {
    const values = sql.includes('?2') ? [run.published_run, run.published_seq] : [run.published_run];
    report.checks.viewReads.parts[name] = (await db.prepare(sql).bind(...values).all()).meta.rows_read;
  }
  // Foundation IV-A: recognition on workerd's D1 (rows read and written as D1 counts them), 500 occurrences.
  const { benchCatalog, storeBench } = await import('../recognition/bench.mjs');
  const recognitionScope = { kind: 'publications', origin: 'primary', channelId: '77', topicId: 31 };
  // Foundation IV-B: the same fixture in the IV-A 'persisted' mode (baseline) and the IV-B 'computed' mode.
  const persistedScope = { kind: 'publications', origin: 'primary', channelId: '77', topicId: 32 };
  const persisted = await storeBench(db, { count: 500, scope: persistedScope, catalog: benchCatalog(persistedScope), mode: 'persisted' });
  const recognition = await storeBench(db, { count: 500, scope: recognitionScope, catalog: benchCatalog(recognitionScope), mode: 'computed' });
  const step = label => recognition.find(entry => entry.label === label);
  assert.equal(step('initial').recognized, 500);
  // D1 counts index entries too: the run row and its update are a small constant, whatever the scope size.
  const costs = JSON.stringify(recognition.map(({ label, rowsRead, rowsWritten }) => [label, rowsRead, rowsWritten]));
  assert.ok(step('rerun_unchanged').rowsWritten <= 10 && step('replay').rowsWritten === step('rerun_unchanged').rowsWritten,
    'unchanged evidence writes only run bookkeeping ' + costs);
  assert.ok(step('new_1').rowsWritten <= 80, 'one new occurrence costs a bounded number of rows ' + costs);
  const shape = list => list.map(({ label, statements, rowsRead, rowsWritten, recognized, ms }) => ({ label, statements, rowsRead, rowsWritten, recognized, ms }));
  report.checks.recognition = shape(recognition);
  report.checks.recognitionPersisted = shape(persisted);
  const initial = { persisted: persisted.find(entry => entry.label === 'initial'), computed: step('initial') };
  report.checks.recognitionPerOccurrence = { persisted: initial.persisted.rowsWritten / 500, computed: initial.computed.rowsWritten / 500 };
  assert.ok(initial.computed.rowsWritten * 4 < initial.persisted.rowsWritten, 'computed recognition writes far less than IV-A ' + costs);
  const small = report.checks.deltaBench[500].find(entry => entry.label === 'delta:20');
  const large = report.checks.deltaBench[5000].find(entry => entry.label === 'delta:20');
  assert.ok(large.rowsWritten <= small.rowsWritten * 1.2 && large.rowsRead <= small.rowsRead * 2 + 50, 'delta cost independent of the base');
  console.log(JSON.stringify(report));
} finally {
  await mf.dispose();
}
