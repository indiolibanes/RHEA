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
export async function storeBench(db, { count, scope, catalog, file }) {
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
  const measure = async (label, task) => {
    const meter = meteredDb(db);
    const before = await size();
    const started = performance.now();
    const outcome = await task(meter.db);
    if (!['completed','applied'].includes(outcome?.outcome)) throw new Error(label + ' did not complete: ' + JSON.stringify(outcome));
    results.push({ label, ms: Math.round(performance.now() - started), statements: meter.totals.statements, rowsWritten: meter.totals.rowsWritten,
      rowsRead: meter.totals.measuredStatements === meter.totals.statements ? meter.totals.rowsRead : null,
      recognized: outcome?.recognized ?? null, storageDelta: before === null ? null : (await size()) - before });
  };
  const authorize = Object.assign(async () => true, { sources: async () => new Set([key]) });
  // Use a dedicated synthetic UTC day so previous ingestion scenarios cannot consume this fixture's budget.
  let fixtureTime = Date.UTC(2001, 0, 15);
  const now = () => ++fixtureTime;
  const recognize = metered => recognizeScope({ db: metered, scope, authorize, owner, now, budget: { dailyRows: 1e12, reserve: 0 },
    limits: { ...recognitionLimits, itemsPerCall: 1e9, maxMillis: 1e9 } });
  await measure('initial', recognize);
  await measure('rerun_unchanged', recognize);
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
  const head = await db.prepare("SELECT h.decision_id, h.message_id, d.annotation_id FROM annotation_head h JOIN annotation_decision d ON d.decision_id = h.decision_id WHERE h.scope_key = ? AND h.field = 'work' LIMIT 1").bind(key).first();
  await measure('human_correction', metered => decide(metered, { scopeKey: key, messageId: head.message_id, field: 'work', expected: head.decision_id,
    action: 'confirm', annotationId: head.annotation_id, decisionId: 'dec:bench-1' }, { principal: 'bench', owner, now, budget:{dailyRows:1e12,reserve:0}, authorized: async () => true }));
  await measure('replay', recognize);
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { localD1 } = await import('../testing/local-d1.mjs');
  const sizes = process.argv.slice(2).map(Number);
  for (const count of sizes.length ? sizes : [500, 5000, 20_000, 50_000]) {
    const scope = { kind: 'publications', origin: 'primary', channelId: '77', topicId: 1 };
    const catalog = benchCatalog(scope);
    const folder = await mkdtemp(join(tmpdir(), 'rhea-recognition-bench-'));
    const file = join(folder, 'index.sqlite');
    const local = localD1({ path: file, migrations: join(import.meta.dirname, '..', 'migrations'), queriesPerInvocation: 1e12 });
    const pipeline = await pipelineBench(count, catalog, scope);
    const store = await storeBench(local.db, { count, scope, catalog, file });
    local.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    console.log(JSON.stringify({ count, pipeline, store, bytes: (await stat(file)).size, rssMb: Math.round(process.memoryUsage().rss / 1e6) }));
    await rm(folder, { recursive: true, force: true });
  }
}
