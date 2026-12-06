// Capacity measurement of the collection index on the local D1 emulator (SQLite file on disk).
// Usage: node convergence/testing/capacity.mjs <occurrences> [perScope=500] [filenameBytes=90]
// Prints one JSON line: database size and bytes per occurrence after a first fill, after a full re-ingestion
// (two snapshots per scope until pruning), and after pruning; rows written (SQLite changes) and an estimate of
// D1 rows written including index entries; queries per page and per scope.
// Synthetic data. These are measurements of SQLite on local disk, not of D1 billing.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectionImporter } from '../importer.mjs';
import { localD1 } from './local-d1.mjs';

const [total = 50_000, perScope = 500, filenameBytes = 90] = process.argv.slice(2).map(Number);
const folder = await mkdtemp(join(tmpdir(), 'rhea-index-capacity-'));
const local = localD1({ path: join(folder, 'index.sqlite'), migrations: join(import.meta.dirname, '..', 'migrations'), queriesPerInvocation: 1000 });
const scopes = Math.ceil(total / perScope);
let generation = 0;
const watermarks = new Map();
const evidence = async (id, { page = 0, watermark } = {}) => {
  const scopeIndex = Number(id.slice(3));
  const current = watermarks.get(id);
  if (watermark && watermark.runId !== current.runId) return { stale: true };
  const count = Math.min(perScope, total - scopeIndex * perScope);
  const pages = Math.ceil(count / 60);
  const from = page * 60;
  const rows = Array.from({ length: Math.min(60, count - from) }, (_, i) => from + i + 1);
  return { format: 'rhea-inventory-evidence-v2', scope: { origin: 'primary', channelId: '41', topicId: scopeIndex + 1, kind: 'publications' },
    watermark: current, coverage: 'verified', count, pages, page, next: page + 1 < pages ? page + 1 : null,
    occurrences: rows.map(id => ({ origin: 'primary', channelId: '41', topicId: scopeIndex + 1, messageId: id * 3 + 100_000, kind: 'document',
      filename: ('[Synthetic] Series - ' + String(id).padStart(5, '0') + ' [1080p]').padEnd(filenameBytes - 4, '_') + '.mkv',
      sizeBytes: 1_400_000_000 + id, ...(id % 7 === 0 && { albumId: '1340' + id }) })) };
};
const importer = collectionImporter({ db: local.db, evidence, access: async () => true });
const queryCounts = [];
async function pass(label) {
  const before = { ...local.metrics };
  const started = performance.now();
  for (let index = 0; index < scopes; index++) {
    const id = 'op-' + index;
    watermarks.set(id, { runId: 'run-' + ++generation, generation, head: 'h'.repeat(64), completedAt: generation });
    const q = local.metrics.queries;
    local.invocation(); // One scope per invocation here; per page in production (see the budget test).
    const result = await importer.importScope({ operationId: id, scope: { kind: 'publications', origin: 'primary', channelId: '41', topicId: index + 1 } });
    if (result.outcome !== 'published') throw new Error(label + ': ' + result.outcome);
    queryCounts.push(local.metrics.queries - q);
  }
  return { seconds: +((performance.now() - started) / 1000).toFixed(2), changes: local.metrics.rowsWritten - before.rowsWritten,
    queries: local.metrics.queries - before.queries, bytes: local.size() };
}
const count = table => local.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n;
const first = await pass('first fill');
const firstRows = { snapshot: count('snapshot_item'), occurrence: count('occurrence'), history: count('item_history') };
const second = await pass('re-ingestion');
const beforePrune = local.size();
let pruned = 0;
for (;;) {
  const { removed } = await importer.pruneSnapshots({ limit: 5000 });
  pruned += removed;
  if (!removed) break;
}
local.sqlite.exec('VACUUM');
const after = local.size();
// D1 counts index entries as written rows. Per occurrence and import: snapshot row (1, WITHOUT ROWID primary key);
// registry upsert (1) plus its secondary index entry (1 when scope_key/last_run change); history row on a first
// observation (1). Staged pages, runs and events are per page or per scope and included in `changes`.
const estimate = (changes, occurrences) => changes + occurrences;
console.log(JSON.stringify({ occurrences: total, perScope, scopes, filenameBytes,
  firstFill: { ...first, bytesPerOccurrence: Math.round(first.bytes / total), rows: firstRows, d1RowsWrittenEstimate: estimate(first.changes, total) },
  reIngestion: { ...second, bytesPerOccurrence: Math.round(second.bytes / total), d1RowsWrittenEstimate: estimate(second.changes, total) },
  afterPrune: { pruned, bytes: after, bytesPerOccurrence: Math.round(after / total), beforePruneBytes: beforePrune },
  queriesPerScope: { min: Math.min(...queryCounts), max: Math.max(...queryCounts) } }));
local.close();
await rm(folder, { recursive: true, force: true });
