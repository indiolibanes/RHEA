// Incremental indexing benchmark (Foundation III-F): what a delta costs against the size of the scope it extends.
//
// `deltaBench(db, options)` runs on any D1-shaped binding: the node:sqlite stand-in (local-d1, rows written are
// SQLite change counts and rows read are not available) or Miniflare's workerd D1 (miniflare-check.mjs in CI,
// which reports D1's own rows_read/rows_written). Neither is the remote, billed D1.
//
// CLI (local stand-in): node convergence/testing/delta-bench.mjs [500 5000 20000 50000]
// Synthetic data only.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectionImporter } from '../importer.mjs';
import { meteredDb } from '../ingestion.mjs';
import { scopePage } from '../view.mjs';

const pageRows = 60;

export async function deltaBench(db, { base, topicId = 7, sizes = [1, 20, 60, 300], revisions = 20 } = {}) {
  const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId };
  const watermark = { runId: crypto.randomUUID(), generation: 1, head: 'f'.repeat(64), completedAt: 1 };
  const id = n => 10_000 + n * 2;
  const row = (messageId, name = 'Synthetic') => ({ origin: 'primary', channelId: '41', topicId, messageId, kind: 'document',
    filename: name + ' ' + String(messageId).padStart(7, '0') + ' [1080p].mkv', sizeBytes: 1_400_000_000 + messageId });
  const evidence = async (_op, { page = 0, watermark: pinned } = {}) => {
    if (pinned && pinned.runId !== watermark.runId) return { stale: true };
    const pages = Math.ceil(base / pageRows);
    const from = page * pageRows;
    return { format: 'rhea-inventory-evidence-v2', scope: { ...scope }, watermark, coverage: 'verified', count: base, pages, page,
      next: page + 1 < pages ? page + 1 : null,
      occurrences: Array.from({ length: Math.min(pageRows, base - from) }, (_, i) => row(id(from + i + 1))) };
  };
  const deltas = new Map();
  let frontier = id(base);
  let prev = null;
  const makeDelta = rows => {
    const deltaId = crypto.randomUUID();
    const through = Math.max(frontier, ...rows.map(item => item.messageId));
    deltas.set(deltaId, { rows, prev, after: frontier, through });
    prev = deltaId;
    frontier = through;
    return deltaId;
  };
  const deltaEvidence = async (_op, deltaId, { page = 0 } = {}) => {
    const delta = deltas.get(deltaId);
    const pages = Math.ceil(delta.rows.length / pageRows);
    return { format: 'rhea-inventory-delta-v1', kind: 'delta', scope: { ...scope }, base: watermark, deltaId, prev: delta.prev,
      range: { after: delta.after, through: delta.through }, count: delta.rows.length, added: delta.rows.filter(item => item.messageId > delta.after).length, pages, page,
      next: page + 1 < pages ? page + 1 : null, completedAt: 2, occurrences: delta.rows.slice(page * pageRows, (page + 1) * pageRows) };
  };
  const measure = async (label, task) => {
    const meter = meteredDb(db);
    const importer = collectionImporter({ db: meter.db, evidence, deltaEvidence, access: async () => true });
    const heap = process.memoryUsage().heapUsed;
    const started = performance.now();
    const outcome = await task(importer, meter.db);
    return { label, outcome: outcome?.outcome ?? outcome?.state, ms: Math.round(performance.now() - started),
      queries: meter.totals.queries, statements: meter.totals.statements, rowsWritten: meter.totals.rowsWritten,
      rowsRead: meter.totals.measuredStatements === meter.totals.statements ? meter.totals.rowsRead : null,
      heapDeltaMb: Math.round((process.memoryUsage().heapUsed - heap) / 1e5) / 10 };
  };
  const results = [];
  results.push(await measure('full:' + base, importer => importer.importScope({ operationId: 'op', scope })));
  let next = base;
  for (const size of sizes) {
    const rows = Array.from({ length: size }, () => row(id(++next)));
    const deltaId = makeDelta(rows);
    results.push(await measure('delta:' + size, importer => importer.applyDelta({ operationId: 'op', deltaId, scope })));
  }
  // Changes without new occurrences: recent posts re-read with new names (revisions).
  const changed = makeDelta(Array.from({ length: revisions }, (_, i) => row(id(base - i), 'Renamed')));
  results.push(await measure('revisions:' + revisions, importer => importer.applyDelta({ operationId: 'op', deltaId: changed, scope })));
  results.push(await measure('replay', importer => importer.applyDelta({ operationId: 'op', deltaId: changed, scope })));
  // Reading the first page of the layered view, as the Cloud would.
  results.push(await measure('view:first_page', (_importer, metered) => scopePage(metered, scope)));
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { localD1 } = await import('./local-d1.mjs');
  const bases = process.argv.slice(2).map(Number);
  for (const base of bases.length ? bases : [500, 5000, 20_000, 50_000]) {
    const folder = await mkdtemp(join(tmpdir(), 'rhea-delta-bench-'));
    const file = join(folder, 'index.sqlite');
    const local = localD1({ path: file, migrations: join(import.meta.dirname, '..', 'migrations'), queriesPerInvocation: 1e9 });
    const before = (await stat(file)).size;
    const results = await deltaBench(local.db, { base });
    local.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const afterFull = results[0];
    console.log(JSON.stringify({ base, storage: { bytes: (await stat(file)).size, initial: before }, rssMb: Math.round(process.memoryUsage().rss / 1e6),
      results, deltaToFullWrites: results.filter(item => item.label.startsWith('delta:')).map(item => [item.label, +(item.rowsWritten / afterFull.rowsWritten).toFixed(4)]) }));
    await rm(folder, { recursive: true, force: true });
  }
}
