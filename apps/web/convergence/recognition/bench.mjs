// Recognition benchmark (Foundation IV-A). Local only: synthetic names, the node:sqlite D1 stand-in or Miniflare's
// workerd D1 (miniflare-check.mjs in CI). Rows written are SQLite change counts on the stand-in; rows read are only
// available on workerd. None of this is a measurement of the remote, billed D1.
//
// CLI: node convergence/recognition/bench.mjs [500 5000 20000 50000]
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectionImporter, scopeKey } from '../importer.mjs';
import { meteredDb } from '../ingestion.mjs';
import { buildAliasIndex } from './aliases.mjs';
import { generateCandidates } from './candidates.mjs';
import { normalize } from './normalize.mjs';
import { parseName } from './parse.mjs';
import { rankCandidates } from './rank.mjs';
import { recognitionLimits, recognizeScope, storeCatalog } from './recognize.mjs';
import { decide } from './store.mjs';
import { materializePage } from './project.mjs';
import { reviewItem, reviewQueueGroups } from './review.mjs';
import { searchTitles } from './search.mjs';
import { clearIndexCache } from './computed.mjs';
import { entityHead, logicalDecision } from '../resolution/registry.mjs';
import { scopePage } from '../view.mjs';

const owner = 'bench@example.invalid';
const words = ['Synthetic', 'Harbor', 'Lantern', 'Comet', 'Orchard', 'Atlas', 'Meadow', 'Signal', 'Archive', 'Garden', 'Engine', 'Canal',
  'Ledger', 'Bastion', 'Kitchen', 'Patrol', 'Cathedral', 'Bakery', 'Express', 'Academy', 'Chronicle', 'Lighthouse', 'Clockwork', 'Tide'];
const adjectives = ['Silent', 'Crimson', 'Velvet', 'Paper', 'Iron', 'Quiet', 'Moonlit', 'Hollow', 'Glass', 'Tidal', 'Copper', 'Amber',
  'Willow', 'Night', 'Rust', 'Aurora', 'Mirror', 'Thunder', 'Pale', 'Sable', 'Orbit', 'Dawn', 'Echo', 'Cobalt', 'Violet', 'Frost'];
const groups = ['Kumo-Subs', 'NebulaFS', 'Lumen-Raws', 'AtelierSubs', 'OrbitFansub', 'Quartz'];

export function benchCatalog(scope, works = 600) {
  return Array.from({ length: works }, (_, i) => ({ workKey: 'work:bench-' + i, sourceScope: scopeKey(scope), provenance: 'bench',
    category: i % 9 === 0 ? 'movie' : 'series', year: 1990 + (i % 35), seasons: 1 + (i % 4),
    titles: [{ text: `${adjectives[i % adjectives.length]} ${words[Math.floor(i / adjectives.length) % words.length]} ${Math.floor(i / 624) ? Math.floor(i / 624) + 1 : ''}`.trim(), kind: 'english' }] }));
}

export function benchName(i, catalog) {
  const work = catalog[(i * 7) % catalog.length];
  const title = work.titles[0].text;
  const ep = 1 + (i % 24);
  const form = i % 5;
  return form === 0 ? `[${groups[i % groups.length]}] ${title} - ${String(ep).padStart(2, '0')} [1080p].mkv` :
    form === 1 ? `${title.replaceAll(' ', '.')}.S0${1 + (i % 3)}E${String(ep).padStart(2, '0')}.1080p.WEB-DL.x264-${groups[i % groups.length]}.mkv` :
      form === 2 ? `${title} S${1 + (i % 3)} E${String(ep).padStart(2, '0')} [720p].mp4` :
        form === 3 ? `Unlisted Title ${i % 97} - ${String(ep).padStart(2, '0')}.mkv` : `${title} ${String(ep).padStart(2, '0')}x${String(ep).padStart(2, '0')}.avi`;
}

// CPU stages over N names, without storage.
export async function pipelineBench(count, catalog, scope) {
  const index = await buildAliasIndex(catalog, { authorized: new Set([scopeKey(scope)]) });
  const names = Array.from({ length: count }, (_, i) => benchName(i, catalog));
  const time = fn => { const started = performance.now(); const value = fn(); return [performance.now() - started, value]; };
  const [normalizeMs] = time(() => names.map(name => normalize(name)));
  const [parseMs, parsed] = time(() => names.map(name => parseName(name)));
  const [candidateMs, generated] = time(() => parsed.map(item => generateCandidates(item, index)));
  const [rankMs, ranked] = time(() => generated.map((item, i) => rankCandidates(item, parsed[i], index)));
  const outcomes = {};
  for (const item of ranked) outcomes[item.outcome] = (outcomes[item.outcome] ?? 0) + 1;
  const round = value => Math.round(value * 10) / 10;
  return { names: count, normalizeMs: round(normalizeMs), parseMs: round(parseMs), candidateMs: round(candidateMs), rankMs: round(rankMs),
    candidatesPerName: round(generated.reduce((sum, item) => sum + item.candidates.length, 0) / count), outcomes,
    heapMb: Math.round(process.memoryUsage().heapUsed / 1e6) };
}

// Storage costs on one scope of `count` occurrences.
export async function storeBench(db, { count, scope, catalog, file, mode = 'computed' }) {
  const key = scopeKey(scope);
  await db.prepare('INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, 1, ?) ON CONFLICT DO NOTHING').bind(key, owner).run();
  let items = Array.from({ length: count }, (_, i) => [1000 + i * 2, benchName(i, catalog)]);
  let run = 0;
  const evidence = async (_op, { page = 0, watermark } = {}) => {
    const mark = { runId: 'bench-' + run, generation: run, head: String(run % 10).repeat(64), completedAt: run };
    if (watermark && watermark.runId !== mark.runId) return { stale: true };
    const pages = Math.max(1, Math.ceil(items.length / 60));
    return { format: 'rhea-inventory-evidence-v2', scope: { ...scope }, watermark: mark, coverage: 'verified', count: items.length, pages, page,
      next: page + 1 < pages ? page + 1 : null, occurrences: items.slice(page * 60, page * 60 + 60).map(([id, filename]) => ({ origin: scope.origin,
        channelId: scope.channelId, topicId: scope.topicId, messageId: id, kind: 'document', filename, sizeBytes: 1_000_000 + id })) };
  };
  const publish = async () => { run++; await collectionImporter({ db, evidence, access: async () => true }).importScope({ operationId: 'op', scope }); };
  await publish();
  await storeCatalog(db, catalog, { owner });
  const size = async () => (file ? (await stat(file)).size : null);
  const results = [];
  const measure = async (label, task, { cold = false } = {}) => {
    if (cold) clearIndexCache();
    const meter = meteredDb(db);
    const before = await size();
    const started = performance.now();
    const heap = process.memoryUsage().heapUsed;
    const outcome = await task(meter.db);
    if (!['completed', 'applied', 'ok'].includes(outcome?.outcome)) throw new Error(label + ' did not complete: ' + JSON.stringify(outcome));
    // rowsWritten is whatever the binding reports: SQLite change counts on the node:sqlite stand-in (no index
    // entries), D1's rows_written on workerd (index entries included). Never compare the two as equivalent.
    results.push({ label, ms: Math.round(performance.now() - started), statements: meter.totals.statements, rowsWritten: meter.totals.rowsWritten,
      rowsRead: meter.totals.measuredStatements === meter.totals.statements ? meter.totals.rowsRead : null,
      recognized: outcome?.recognized ?? null, storageDelta: before === null ? null : (await size()) - before,
      heapDeltaMb: Math.round((process.memoryUsage().heapUsed - heap) / 1e5) / 10 });
  };
  const authorize = Object.assign(async () => true, { sources: async () => new Set([key]) });
  // Use a dedicated synthetic UTC day so previous ingestion scenarios cannot consume this fixture's budget.
  let fixtureTime = Date.UTC(2001, 0, 15);
  const now = () => ++fixtureTime;
  const context = { principal: 'bench', owner, now, budget: { dailyRows: 1e12, reserve: 0 }, authorized: async () => true, sources: new Set([key]) };
  const recognize = metered => recognizeScope({ db: metered, scope, authorize, owner, now, mode, budget: { dailyRows: 1e12, reserve: 0 },
    limits: { ...recognitionLimits, itemsPerCall: 1e9, maxMillis: 1e9 } });
  await measure('initial', recognize, { cold: true });
  await measure('rerun_unchanged', recognize);
  const page = async metered => {
    const view = await scopePage(metered, scope);
    const fields = await materializePage(metered, { scope, items: view.items, authorized: true, sources: new Set([key]) });
    return { outcome: fields.size ? 'ok' : 'empty' };
  };
  await measure('page_query_cold', page, { cold: true });
  await measure('page_query_warm', page);
  const queued = (await reviewQueueGroups(db, key, context)).groups[0];
  await measure('review_queue', async metered => ({ outcome: (await reviewQueueGroups(metered, key, context)).groups ? 'ok' : 'error' }));
  const target = queued?.first ?? 1000;
  await measure('review_candidates', async metered => ({ outcome: (await reviewItem(metered, key, target, context)).fields ? 'ok' : 'error' }));
  await measure('search', async metered => ({ outcome: (await searchTitles(metered, { scopes: [key], query: catalog[0].titles[0].text, limit: 20 }, context)).state }));
  items = [...items, [1000 + count * 2, benchName(count, catalog)]];
  await publish();
  await measure('new_1', recognize);
  items = [...items, ...Array.from({ length: 20 }, (_, i) => [1002 + (count + i) * 2, benchName(count + 1 + i, catalog)])];
  await publish();
  await measure('new_20', recognize);
  await measure('alias_change', async metered => {
    await storeCatalog(metered, [{ workKey: 'work:bench-new', sourceScope: key, provenance: 'bench', category: 'series', titles: [{ text: 'Unlisted Title 5', kind: 'english' }] }], { owner });
    return recognize(metered);
  });
  await measure('rule_change', async metered => {
    await metered.prepare("UPDATE recognition_input SET rules = 'rules-0' WHERE scope_key = ?").bind(key).run();
    return recognize(metered);
  });
  const resolved = (await db.prepare("SELECT message_id FROM recognition_input WHERE scope_key = ? AND outcome = 'resolved' ORDER BY message_id LIMIT 2").bind(key).all()).results;
  const confirm = async (metered, message, clientKey) => {
    const item = await reviewItem(metered, key, message, context);
    return decide(metered, { scopeKey: key, messageId: message, field: 'work', expected: item.fields.work.head.decision, action: 'confirm',
      annotationId: item.fields.work.head.annotation, decisionId: clientKey }, context);
  };
  await measure('human_confirmation', metered => confirm(metered, resolved[0].message_id, 'dec:bench-1'));
  await measure('human_correction', async metered => {
    const item = await reviewItem(metered, key, resolved[0].message_id, context);
    return decide(metered, { scopeKey: key, messageId: resolved[0].message_id, field: 'episode', expected: item.fields.episode?.head.decision ?? null,
      action: 'correct', value: 99, candidate: 'candidate:bench', run: item.run, seq: item.seq, decisionId: 'dec:bench-2' }, context);
  });
  await measure('replay', recognize);
  // Merge and its undo between two promoted works.
  await confirm(db, resolved[1].message_id, 'dec:bench-3');
  const promoted = [];
  for (const [index, row] of resolved.entries()) {
    const head = await db.prepare("SELECT h.decision_id, a.value FROM annotation_head h JOIN annotation_decision d USING (decision_id) JOIN annotation a USING (annotation_id) WHERE h.scope_key = ? AND h.message_id = ? AND h.field = 'work' AND h.human = 1").bind(key, row.message_id).first();
    const work = JSON.parse(head.value);
    if (promoted.includes(work)) continue;
    // Work keys of the synthetic catalog repeat across fixture scopes sharing one database (the Miniflare check runs
    // both modes on one binding): an entity already registered is reused, never registered twice.
    if (!(await entityHead(db, work))?.version) {
      await logicalDecision(db, { scopeKey: key, entityId: work, op: 'promote', kind: 'work', basis: { messageId: row.message_id, decision: head.decision_id },
        clientKey: 'lgd:bench-p' + index }, context);
    }
    promoted.push(work);
  }
  const version = async entity => (await entityHead(db, entity)).version;
  if (promoted.length === 2 && (await entityHead(db, promoted[0])).state === 'active' && (await entityHead(db, promoted[1])).state === 'active') {
    const merging = await version(promoted[1]);
    await measure('merge', metered => logicalDecision(metered, { scopeKey: key, entityId: promoted[1], op: 'merge', target: promoted[0], expectedVersion: merging,
      clientKey: 'lgd:bench-m' }, context));
    await measure('restore', metered => logicalDecision(metered, { scopeKey: key, entityId: promoted[1], op: 'restore', expectedVersion: merging + 1,
      clientKey: 'lgd:bench-r' }, context));
  }
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { localD1 } = await import('../testing/local-d1.mjs');
  const sizes = process.argv.slice(2).map(Number);
  for (const count of sizes.length ? sizes : [500, 5000, 20_000, 50_000]) {
    const scope = { kind: 'publications', origin: 'primary', channelId: '77', topicId: 1 };
    const catalog = benchCatalog(scope);
    const pipeline = await pipelineBench(count, catalog, scope);
    for (const mode of (process.env.RHEA_BENCH_MODES ?? 'persisted,computed').split(',')) {
      const folder = await mkdtemp(join(tmpdir(), 'rhea-recognition-bench-'));
      const file = join(folder, 'index.sqlite');
      const local = localD1({ path: file, migrations: join(import.meta.dirname, '..', 'migrations'), queriesPerInvocation: 1e12 });
      const store = await storeBench(local.db, { count, scope, catalog, file, mode });
      local.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const rows = Object.fromEntries(['annotation', 'annotation_decision', 'annotation_head', 'recognition_candidate', 'occurrence_attribute', 'recognition_input',
        'review_transition'].map(table => [table, local.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n]));
      console.log(JSON.stringify({ count, mode, pipeline, store, rows, bytes: (await stat(file)).size, rssMb: Math.round(process.memoryUsage().rss / 1e6) }));
      local.close?.();
      await rm(folder, { recursive: true, force: true });
    }
  }
}
