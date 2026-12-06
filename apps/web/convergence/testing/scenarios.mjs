// Write and size measurements per ingestion scenario on the local D1 stand-in (SQLite on disk).
// Usage: node convergence/testing/scenarios.mjs [scopes=20] [perScope=500]
// "changes" is SQLite's count of rows inserted, updated or deleted. "d1Estimate" adds one entry per secondary
// index touched by a registry write (D1 counts index entries as rows written). Neither is a provider metric.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectionImporter } from '../importer.mjs';
import { localD1, SimulatedCrash } from './local-d1.mjs';

const [scopes = 20, perScope = 500] = process.argv.slice(2).map(Number);
const total = scopes * perScope;
const folder = await mkdtemp(join(tmpdir(), 'rhea-index-scenarios-'));
const local = localD1({ path: join(folder, 'index.sqlite'), migrations: join(import.meta.dirname, '..', 'migrations'), queriesPerInvocation: 1e9 });
let generation = 0;
const state = new Map();
const item = (index, id, version = 0) => ({ origin: 'primary', channelId: '41', topicId: index + 1, messageId: id, kind: 'document',
  filename: ('[Synthetic] Series - ' + String(id).padStart(6, '0') + (version ? ' v' + version : '') + ' [1080p]').padEnd(86, '_') + '.mkv',
  sizeBytes: 1_400_000_000 + id });
const evidence = async (id, { page = 0, watermark } = {}) => {
  const s = state.get(id);
  if (watermark && watermark.runId !== s.watermark.runId) return { stale: true };
  const pages = Math.max(1, Math.ceil(s.items.length / 60));
  return { format: 'rhea-inventory-evidence-v2', scope: { origin: 'primary', channelId: '41', topicId: s.index + 1, kind: 'publications' },
    watermark: s.watermark, coverage: s.items.length ? 'verified' : 'empty', count: s.items.length, pages: s.items.length ? pages : 0, page,
    next: page + 1 < pages ? page + 1 : null, occurrences: s.items.slice(page * 60, page * 60 + 60) };
};
const publish = (index, items) => state.set('op-' + index, { index, items, watermark: { runId: 'run-' + ++generation, generation, head: 'h'.repeat(64), completedAt: generation } });
async function measure(label, change, { crashAfterPages, budgetPages } = {}) {
  const before = local.metrics.rowsWritten;
  const registryBefore = local.sqlite.prepare('SELECT count(*) AS n, sum(removed_run IS NOT NULL) AS removed, group_concat(DISTINCT last_run) AS runs FROM occurrence').get();
  const started = performance.now();
  const wallStart = Date.now();
  let interruptions = 0;
  for (let index = 0; index < scopes; index++) {
    publish(index, change(index));
    const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: index + 1 };
    if (crashAfterPages !== undefined && index === 0) {
      // A crash in the middle of staging page `crashAfterPages`, then a new process resumes after the lease expires.
      let clock = Date.now();
      local.crashBefore(4 + crashAfterPages * 10);
      await collectionImporter({ db: local.db, evidence, access: async () => true, now: () => clock, writer: 'dead' })
        .importScope({ operationId: 'op-' + index, scope }).catch(error => { if (!(error instanceof SimulatedCrash)) throw error; interruptions++; });
      local.revive();
      clock += 300_000;
      const result = await collectionImporter({ db: local.db, evidence, access: async () => true, now: () => clock }).importScope({ operationId: 'op-' + index, scope });
      if (result.outcome !== 'published') throw new Error(label + ': ' + result.outcome);
      continue;
    }
    if (budgetPages !== undefined && index === 0) {
      // The budget stops the import after `budgetPages` pages; a later invocation continues.
      let allowed = budgetPages;
      const stopped = await collectionImporter({ db: local.db, evidence, access: async () => true,
        allowUnit: async unit => unit.kind !== 'page' || allowed-- > 0 }).importScope({ operationId: 'op-' + index, scope });
      if (stopped.outcome !== 'waiting_quota') throw new Error(label + ': expected a budget stop, got ' + stopped.outcome);
      interruptions++;
    }
    const result = await collectionImporter({ db: local.db, evidence, access: async () => true }).importScope({ operationId: 'op-' + index, scope });
    if (result.outcome !== 'published') throw new Error(label + ': ' + result.outcome);
  }
  const after = local.sqlite.prepare('SELECT count(*) AS n, sum(removed_run IS NOT NULL) AS removed FROM occurrence').get();
  const changes = local.metrics.rowsWritten - before;
  // Registry rows written this scenario: inserted, changed or tombstoned (each touches the live index).
  const registryWrites = local.sqlite.prepare("SELECT count(*) AS n FROM occurrence WHERE last_seen_at >= ? OR removed_at >= ?").get(wallStart, wallStart).n;
  void registryBefore;
  return { scenario: label, changes, registryWrites, d1Estimate: changes + registryWrites, perOccurrence: +(changes / total).toFixed(2),
    occurrences: after.n, removed: after.removed, interruptions, bytes: local.size(), seconds: +((performance.now() - started) / 1000).toFixed(2) };
}
const base = index => Array.from({ length: perScope }, (_, i) => item(index, i * 3 + 1000));
const results = [];
results.push(await measure('first fill', base));
results.push(await measure('re-import, unchanged', base));
results.push(await measure('re-import, 2% new', index => [...base(index), ...Array.from({ length: perScope / 50 }, (_, i) => item(index, 900_000 + i))]));
results.push(await measure('metadata changed on 10%', index => base(index).map((row, i) => i % 10 === 0 ? item(index, row.messageId, 1) : row)));
results.push(await measure('5% removed (tombstones)', index => base(index).filter((_, i) => i % 20 !== 0)));
results.push(await measure('re-import with a crash mid-scope', index => base(index).filter((_, i) => i % 20 !== 0), { crashAfterPages: 3 }));
results.push(await measure('re-import interrupted by the budget', index => base(index).filter((_, i) => i % 20 !== 0), { budgetPages: 4 }));
let pruned = 0;
for (;;) {
  const { removed } = await collectionImporter({ db: local.db, evidence, access: async () => true }).pruneSnapshots({ limit: 5000 });
  pruned += removed;
  if (!removed) break;
}
results.push({ scenario: 'prune old snapshots', changes: pruned, bytes: local.size() });
console.log(JSON.stringify({ scopes, perScope, total, results }));
local.close();
await rm(folder, { recursive: true, force: true });
