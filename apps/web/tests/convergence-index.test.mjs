// Foundation III: the collection index on a local D1 emulator, fed by evidence fixtures in the reader's format.
// Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { collectionImporter, scopeKey } from '../convergence/importer.mjs';
import { coverage, scopePage, viewRequest } from '../convergence/view.mjs';
import { identifyTopic, linkOccurrence, normalizedTitle, observeTopicTitle } from '../convergence/identity.mjs';
import { localD1, SimulatedCrash } from '../convergence/testing/local-d1.mjs';

const migrations = join(import.meta.dirname, '..', 'convergence', 'migrations');

// Evidence fixtures: what `maintenance.evidence` answers for each inventory operation. `complete(id, scope, items)`
// records a completed traversal (a new watermark); `partial(id)` makes the operation have no completed evidence.
function evidenceSource({ perPage = 4 } = {}) {
  const operations = new Map();
  const calls = [];
  let runs = 0;
  const source = {
    calls,
    complete(id, scope, items) {
      runs++;
      const pages = [];
      for (let index = 0; index < items.length; index += perPage) pages.push(items.slice(index, index + perPage));
      operations.set(id, { scope, pages, watermark: { runId: 'run-' + runs, generation: runs, head: 'h'.repeat(63) + (runs % 10), completedAt: 1000 + runs },
        count: items.length });
    },
    partial(id) {
      operations.get(id).watermark = null;
    },
    tamper(id, change) {
      change(operations.get(id));
    },
    async evidence(id, { page = 0, watermark } = {}) {
      calls.push({ id, page });
      const op = operations.get(id);
      if (!op?.watermark) return null;
      if (watermark && (watermark.runId !== op.watermark.runId || watermark.generation !== op.watermark.generation ||
          watermark.head !== op.watermark.head)) return { stale: true, watermark: op.watermark };
      if (page >= Math.max(1, op.pages.length)) return null;
      const { scope } = op;
      const rows = op.pages[page] ?? [];
      return { format: 'rhea-inventory-evidence-v2', scope: { origin: scope.origin, channelId: scope.channelId,
        ...(scope.kind === 'publications' ? { topicId: scope.topicId, kind: 'publications' } : { kind: 'directory' }) },
      watermark: { ...op.watermark }, coverage: op.count ? 'verified' : 'empty', count: op.count, pages: op.pages.length, page,
      next: page + 1 < op.pages.length ? page + 1 : null,
      occurrences: rows.map(item => scope.kind === 'publications' ?
        { origin: scope.origin, channelId: scope.channelId, topicId: scope.topicId, messageId: item.id, kind: 'document',
          filename: item.filename ?? 'Synthetic ' + item.id + '.mkv', sizeBytes: item.size ?? 1000 + item.id } :
        { origin: scope.origin, channelId: scope.channelId, topicId: item.id, title: item.title ?? 'Synthetic topic ' + item.id }) };
    },
  };
  return source;
}
const publications = (topicId, origin = 'primary', channelId = '41') => ({ kind: 'publications', origin, channelId, topicId });
const directory = (origin = 'primary', channelId = '41') => ({ kind: 'directory', origin, channelId });
const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));

function setup({ perPage, now } = {}) {
  const local = localD1({ migrations, queriesPerInvocation: 1000 });
  const source = evidenceSource({ perPage });
  const access = { allowed: true, calls: 0 };
  let clock = now ?? 10_000;
  const make = (options = {}) => collectionImporter({ db: local.db, evidence: (id, input) => source.evidence(id, input),
    access: async () => { access.calls++; return access.allowed; }, now: () => clock, ...options });
  return { local, db: local.db, source, access, importer: make(), make, tick: ms => { clock += ms; }, time: () => clock };
}
async function view(db, scope) {
  const items = [];
  let run;
  for (let after = 0; ;) {
    const page = await scopePage(db, scope, { after, run });
    if (page.state !== 'ok') return page;
    run = page.run;
    items.push(...page.items);
    if (page.next === null) return { ...page, items };
    after = page.next;
  }
}
const visible = async (db, scope) => (await view(db, scope)).items?.map(item => item.messageId ?? item.topicId);
const registry = async (db, scope) => (await db.prepare(
  'SELECT message_id AS id, removed_run IS NOT NULL AS removed FROM occurrence WHERE scope_key = ? ORDER BY message_id').bind(scopeKey(scope)).all()).results
  .map(row => ({ ...row }));
const historyOf = async (db, scope) => (await db.prepare(
  'SELECT item_id, event FROM item_history WHERE scope_key = ? ORDER BY observed_at, item_id, event').bind(scopeKey(scope)).all()).results
  .map(row => row.item_id + ':' + row.event);

test('a completed traversal is staged invisibly, verified, published, and reconciled into the registry', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', scope, ids(1, 10));
  assert.equal((await scopePage(s.db, scope)).state, 'not_indexed');
  const result = await s.importer.importScope({ operationId: 'op-1', scope });
  assert.equal(result.outcome, 'published');
  assert.deepEqual(await visible(s.db, scope), ids(1, 10).map(item => item.id));
  const page = await view(s.db, scope);
  assert.equal(page.coverage, 'verified');
  assert.equal(page.historyCurrent, true);
  assert.equal(page.items[0].link, 'https://t.me/c/41/7/1');
  assert.equal((await registry(s.db, scope)).length, 10);
  // Importing the same watermark again changes nothing.
  assert.equal((await s.importer.importScope({ operationId: 'op-1', scope })).outcome, 'replayed');
  assert.equal((await s.db.prepare('SELECT count(*) AS n FROM snapshot_item').first('n')), 10);
  assert.equal(s.access.calls, 3, 'access before reading, before publishing, and again on the replay');
});

test('a resumable import: page budget, a crash mid-import, and a restart continue without duplicates', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', scope, ids(1, 10));
  await s.importer.importScope({ operationId: 'op-1', scope });
  s.source.complete('op-1', scope, ids(3, 14));
  const limited = s.make({ maxPagesPerCall: 1 });
  assert.equal((await limited.importScope({ operationId: 'op-1', scope })).outcome, 'in_progress');
  assert.deepEqual(await visible(s.db, scope), ids(1, 10).map(item => item.id), 'staged pages are invisible');
  // The worker dies in the middle of staging the next page: the batch rolls back.
  s.local.crashBefore(6);
  await assert.rejects(limited.importScope({ operationId: 'op-1', scope }), SimulatedCrash);
  s.local.revive(); // A new process; the dead one never released its lease.
  assert.deepEqual(await visible(s.db, scope), ids(1, 10).map(item => item.id), 'the published view is unchanged');
  // A restarted worker (another writer) waits for the dead writer's lease to expire, then resumes.
  const restarted = s.make();
  assert.equal((await restarted.importScope({ operationId: 'op-1', scope })).outcome, 'competing');
  s.tick(200_000);
  const done = await restarted.importScope({ operationId: 'op-1', scope });
  assert.equal(done.outcome, 'published');
  assert.deepEqual(await visible(s.db, scope), ids(3, 14).map(item => item.id));
  const pages = await s.db.prepare('SELECT page, rows FROM staged_page WHERE run_key = ? ORDER BY page').bind(done.runKey).all();
  assert.deepEqual(pages.results.map(row => row.page), [0, 1, 2], 'each page staged once');
  assert.deepEqual(await registry(s.db, scope), [
    { id: 1, removed: 1 }, { id: 2, removed: 1 }, ...ids(3, 14).map(item => ({ id: item.id, removed: 0 }))]);
});

test('competing importers: one writer per scope; the other changes nothing', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', scope, ids(1, 12));
  const first = s.make({ maxPagesPerCall: 1 });
  const second = s.make();
  assert.equal((await first.importScope({ operationId: 'op-1', scope })).outcome, 'in_progress');
  // The first holds the lease only while it runs; mid-run it is taken by the second only after expiry.
  await s.db.prepare('UPDATE scope SET writer = ?, writer_until = ? WHERE scope_key = ?').bind('other-process', s.time() + 60_000, scopeKey(scope)).run();
  assert.equal((await second.importScope({ operationId: 'op-1', scope })).outcome, 'competing');
  assert.equal((await scopePage(s.db, scope)).state, 'not_indexed');
  s.tick(61_000);
  assert.equal((await second.importScope({ operationId: 'op-1', scope })).outcome, 'published');
  // Defense in depth: if the published pointer moves between verification and publication (a writer that
  // ignored the lease), the compare-and-swap refuses and the view is the other writer's.
  s.source.complete('op-1', scope, ids(1, 13));
  const published = (await s.db.prepare('SELECT published_run FROM scope WHERE scope_key = ?').bind(scopeKey(scope)).first('published_run'));
  let checks = 0;
  const racing = s.make({ access: async () => {
    if (++checks === 2) {
      await s.db.prepare(`INSERT INTO import_run (run_key, scope_key, evidence_run, generation, head, completed_at, coverage,
        expected_pages, expected_count, status, started_at) SELECT 'rogue', scope_key, 'rogue', 0, '', 0, 'verified', 0, 0, 'published', 0
        FROM scope WHERE scope_key = ?`).bind(scopeKey(scope)).run();
      await s.db.prepare("UPDATE scope SET published_run = 'rogue' WHERE scope_key = ?").bind(scopeKey(scope)).run();
    }
    return true;
  } });
  const refused = await racing.importScope({ operationId: 'op-1', scope });
  assert.equal(refused.outcome, 'stale');
  assert.equal(refused.reason, 'published_moved');
  assert.equal(await s.db.prepare('SELECT published_run FROM scope WHERE scope_key = ?').bind(scopeKey(scope)).first('published_run'), 'rogue');
  assert.notEqual(published, 'rogue');
});

test('a watermark that changes between pages abandons the run and keeps the published view', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', scope, ids(1, 8));
  await s.importer.importScope({ operationId: 'op-1', scope });
  s.source.complete('op-1', scope, ids(1, 6));
  const stepwise = s.make({ maxPagesPerCall: 1 });
  await stepwise.importScope({ operationId: 'op-1', scope });
  s.source.complete('op-1', scope, ids(1, 7)); // A newer completed traversal arrives mid-import.
  s.tick(1);
  const mid = await s.make().importScope({ operationId: 'op-1', scope });
  assert.equal(mid.outcome, 'published', 'the newer watermark is imported from the start');
  const runs = await s.db.prepare('SELECT status FROM import_run ORDER BY started_at, run_key').all();
  assert.deepEqual(runs.results.map(row => row.status).toSorted(), ['published', 'superseded', 'superseded']);
  assert.deepEqual(await visible(s.db, scope), ids(1, 7).map(item => item.id));
  assert.deepEqual((await registry(s.db, scope)).filter(row => row.removed).map(row => row.id), [8]);
  // A page whose watermark no longer matches: stale, nothing published.
  s.source.complete('op-1', scope, ids(1, 12));
  await s.make({ maxPagesPerCall: 1 }).importScope({ operationId: 'op-1', scope });
  s.source.tamper('op-1', op => { op.watermark = { ...op.watermark, head: 'x'.repeat(64) }; });
  const fresh = s.make();
  s.tick(1);
  // The importer re-reads page 0 and sees a new watermark: the old staging run is superseded, the new one runs.
  assert.equal((await fresh.importScope({ operationId: 'op-1', scope })).outcome, 'published');
  assert.deepEqual(await visible(s.db, scope), ids(1, 12).map(item => item.id));
});

test('stale evidence mid-run, lost access, or a partial traversal never publish and never create tombstones', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', scope, ids(1, 12));
  await s.importer.importScope({ operationId: 'op-1', scope });
  const published = await visible(s.db, scope);
  const history = await historyOf(s.db, scope);
  // Stale between pages: the reader answers stale for the pinned watermark.
  s.source.complete('op-1', scope, ids(1, 10));
  const evidence = s.source.evidence;
  let served = 0;
  const flaky = s.make({ evidence: async (id, input) => {
    if (input?.page && ++served === 1) return { stale: true };
    return evidence(id, input);
  } });
  assert.equal((await flaky.importScope({ operationId: 'op-1', scope })).outcome, 'stale');
  // Access lost after staging, before publication.
  let checks = 0;
  const losing = s.make({ access: async () => ++checks < 2 });
  assert.equal((await losing.importScope({ operationId: 'op-1', scope })).outcome, 'denied');
  assert.equal((await scopePage(s.db, scope)).state, 'unavailable', 'access loss hides the scope');
  // Partial traversal: no completed evidence at all.
  s.source.partial('op-1');
  s.access.allowed = true;
  assert.equal((await s.importer.importScope({ operationId: 'op-1', scope })).outcome, 'stale');
  assert.deepEqual(await visible(s.db, scope), published, 'the earlier result is still the published one');
  assert.deepEqual(await historyOf(s.db, scope), history, 'no tombstones, no history change');
  assert.equal((await registry(s.db, scope)).filter(row => row.removed).length, 0);
  // A completed traversal with access: published, and only now are absent items tombstoned.
  s.source.complete('op-1', scope, ids(1, 3));
  assert.equal((await s.importer.importScope({ operationId: 'op-1', scope })).outcome, 'published');
  assert.deepEqual((await registry(s.db, scope)).filter(row => row.removed).map(row => row.id), ids(4, 12).map(item => item.id));
});

test('evidence for another scope, origin or format is refused; a verified empty scope publishes and tombstones', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', publications(8), ids(1, 3));
  assert.equal((await s.importer.importScope({ operationId: 'op-1', scope })).outcome, 'failed');
  s.source.complete('op-2', publications(7, 'backup', '42'), ids(1, 3));
  assert.equal((await s.importer.importScope({ operationId: 'op-2', scope })).outcome, 'failed');
  s.source.complete('op-3', scope, ids(1, 3));
  s.source.tamper('op-3', op => { op.pages[0][1] = { id: 2 }; });
  const original = s.source.evidence;
  const wrongFormat = s.make({ evidence: async (id, input) => ({ ...await original(id, input), format: 'rhea-inventory-evidence-v1' }) });
  assert.equal((await wrongFormat.importScope({ operationId: 'op-3', scope })).outcome, 'failed');
  assert.equal((await scopePage(s.db, scope)).state, 'not_indexed');
  assert.equal((await s.importer.importScope({ operationId: 'op-3', scope })).outcome, 'published');
  s.source.complete('op-3', scope, []);
  const empty = await s.importer.importScope({ operationId: 'op-3', scope });
  assert.equal(empty.outcome, 'published');
  const page = await view(s.db, scope);
  assert.equal(page.coverage, 'empty');
  assert.deepEqual(page.items, []);
  assert.deepEqual((await registry(s.db, scope)).map(row => row.removed), [1, 1, 1], 'a complete empty traversal removes what it no longer finds');
});

test('the same physical publication reappearing is one occurrence with its history', async () => {
  const s = setup();
  const scope = publications(7);
  for (const items of [ids(1, 3), ids(1, 2), ids(1, 3)]) {
    s.source.complete('op-1', scope, items);
    s.tick(1000);
    assert.equal((await s.importer.importScope({ operationId: 'op-1', scope })).outcome, 'published');
  }
  assert.deepEqual(await registry(s.db, scope), ids(1, 3).map(item => ({ id: item.id, removed: 0 })));
  assert.deepEqual((await historyOf(s.db, scope)).filter(line => line.startsWith('3:')), ['3:appeared', '3:removed', '3:reappeared']);
  // The same message ID in another topic or origin is a different physical occurrence.
  s.source.complete('op-2', publications(9), ids(1, 3));
  s.source.complete('op-3', publications(7, 'backup', '42'), ids(1, 3));
  await s.importer.importScope({ operationId: 'op-2', scope: publications(9) });
  await s.importer.importScope({ operationId: 'op-3', scope: publications(7, 'backup', '42') });
  assert.equal(await s.db.prepare('SELECT count(*) AS n FROM occurrence').first('n'), 9);
});

test('coverage: a directory proves discovery only, backup never stands in for primary, optional is never required', async () => {
  const s = setup();
  const topics = [{ id: 7, title: 'Letter A' }, { id: 9, title: 'Letter B' }];
  s.source.complete('dir-a', directory(), topics);
  s.source.complete('dir-b', directory('backup', '42'), topics);
  s.source.complete('dir-c', directory('optional', '43'), [{ id: 5 }]);
  for (const [id, scope] of [['dir-a', directory()], ['dir-b', directory('backup', '42')], ['dir-c', directory('optional', '43')]]) {
    assert.equal((await s.importer.importScope({ operationId: id, scope })).outcome, 'published');
  }
  let report = await coverage(s.local.reader);
  assert.equal(report.origins.primary.directoryIndexed, true);
  assert.equal(report.origins.primary.complete, false, 'topics discovered, publications not traversed');
  assert.equal(report.required, false);
  // Backup publications complete: primary is still incomplete.
  for (const topic of topics) {
    s.source.complete('b-' + topic.id, publications(topic.id, 'backup', '42'), ids(1, 2));
    await s.importer.importScope({ operationId: 'b-' + topic.id, scope: publications(topic.id, 'backup', '42') });
  }
  report = await coverage(s.local.reader);
  assert.equal(report.origins.backup.complete, true);
  assert.equal(report.required, false);
  for (const topic of topics) {
    s.source.complete('a-' + topic.id, publications(topic.id), ids(1, 2));
    await s.importer.importScope({ operationId: 'a-' + topic.id, scope: publications(topic.id) });
  }
  report = await coverage(s.local.reader);
  assert.equal(report.required, true, 'primary complete; the optional origin is not needed');
  assert.equal(report.origins.optional.complete, false);
  assert.equal(report.origins.optional.required, false);
  // Losing access to a primary topic makes it unavailable, so primary is no longer complete; history stays.
  s.access.allowed = false;
  await s.importer.importScope({ operationId: 'a-7', scope: publications(7) });
  assert.equal((await coverage(s.local.reader)).required, false);
  assert.equal((await registry(s.db, publications(7))).length, 2);
});

test('a topic keeps its identity through title changes; matches by title stay provisional or ambiguous', async () => {
  const s = setup();
  const scope = directory();
  s.source.complete('dir', scope, [{ id: 7, title: 'Letter K [NEW]' }]);
  await s.importer.importScope({ operationId: 'dir', scope });
  s.source.complete('dir', scope, [{ id: 7, title: 'K' }]);
  s.tick(1000);
  await s.importer.importScope({ operationId: 'dir', scope });
  assert.deepEqual(await historyOf(s.db, scope), ['7:appeared', '7:retitled']);
  const topic = { origin: 'primary', channelId: '41', topicId: 7 };
  await observeTopicTitle(s.db, topic, 'Letter K [NEW]', 1);
  await observeTopicTitle(s.db, topic, 'K', 2);
  await observeTopicTitle(s.db, topic, 'K', 3);
  assert.equal(await s.db.prepare("SELECT count(*) AS n FROM identity_history WHERE event = 'title'").first('n'), 2);
  assert.equal(normalizedTitle('Kaguya-sama: Love is War [1080p] (2019)'), 'kaguya sama love is war');
  const candidates = [{ workId: 1, title: 'Kaguya-sama: Love is War' }, { workId: 2, title: 'Kaguya sama love is war' }];
  await s.db.prepare("INSERT INTO work (work_id, title, created_at) VALUES (1, 'A', 0), (2, 'B', 0)").run();
  const ambiguous = await identifyTopic(s.db, topic, { title: 'Kaguya-sama - Love is War' }, 4, candidates);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.candidates, [1, 2]);
  const provisional = await identifyTopic(s.db, topic, { title: 'Kaguya-sama: Love is War' }, 5, candidates.slice(0, 1));
  assert.equal(provisional.status, 'provisional');
  const confirmed = await identifyTopic(s.db, topic, { provider: 'myanimelist', providerId: '37999', title: 'Kaguya-sama' }, 6);
  assert.equal(confirmed.status, 'confirmed');
  const kept = await identifyTopic(s.db, topic, { title: 'Kaguya-sama: Love is War' }, 7, candidates.slice(1));
  assert.deepEqual(kept, { status: 'confirmed', workId: confirmed.workId, kept: true }, 'a title match never replaces a provider ID');
  // Two release versions claimed for one physical publication are both kept, marked ambiguous.
  const pubs = publications(7);
  s.source.complete('p', pubs, ids(1, 1));
  await s.importer.importScope({ operationId: 'p', scope: pubs });
  await s.db.prepare("INSERT INTO edition (edition_id, work_id, kind, label) VALUES (1, ?, 'season', 'S1')").bind(confirmed.workId).run();
  await s.db.prepare("INSERT INTO release (release_id, edition_id, label) VALUES (1, 1, 'v1'), (2, 1, 'v2')").run();
  const occurrence = { origin: 'primary', channelId: '41', topicId: 7, messageId: 1 };
  await linkOccurrence(s.db, occurrence, 1, { method: 'filename_reference', confidence: 0.6 }, 8);
  const links = await linkOccurrence(s.db, occurrence, 2, { method: 'normalized_title', confidence: 0.5 }, 9);
  assert.deepEqual(links.map(row => row.status), ['ambiguous', 'ambiguous']);
});

test('reads use indexes, the view cannot write, and the authorized handler checks owner and live access', async () => {
  const s = setup();
  const scope = publications(7);
  s.source.complete('op-1', scope, ids(1, 300));
  await s.importer.importScope({ operationId: 'op-1', scope });
  const run = (await view(s.db, scope)).run;
  const plans = [
    s.local.plan('SELECT item_id FROM snapshot_item WHERE run_key = ? AND item_id > ? ORDER BY item_id LIMIT 101', run, 0),
    s.local.plan('SELECT message_id FROM occurrence WHERE scope_key = ? AND removed_run IS NULL AND message_id > ? ORDER BY message_id LIMIT 400', scopeKey(scope), 0),
    s.local.plan(`SELECT message_id FROM occurrence WHERE scope_key = ? AND removed_run IS NULL AND message_id > ? AND message_id <= ?
      AND NOT EXISTS (SELECT 1 FROM snapshot_item i WHERE i.run_key = ? AND i.item_id = occurrence.message_id)`, scopeKey(scope), 0, 400, run),
    s.local.plan('SELECT published_run FROM scope WHERE scope_key = ?', scopeKey(scope)),
  ];
  for (const plan of plans) assert.ok(plan.every(line => !/^SCAN (snapshot_item|occurrence|scope)\b/.test(line)), plan.join(' / '));
  assert.ok(plans[1].some(line => /occurrence_scope_live/.test(line)), plans[1].join(' / '));
  assert.ok(plans[2].some(line => /occurrence_scope_live/.test(line)) && plans[2].some(line => /SEARCH i USING PRIMARY KEY/.test(line)), plans[2].join(' / '));
  // The view works through a binding that refuses writes.
  assert.equal((await view(s.local.reader, scope)).items.length, 300);
  assert.throws(() => s.local.reader.prepare('DELETE FROM occurrence'));
  await s.db.prepare("INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, 0, 'owner-sub')").bind(scopeKey(scope)).run();
  const request = query => viewRequest({ db: s.local.reader, actor: 'owner-sub', owner: 'owner-sub', access: async () => s.access.allowed, query });
  assert.equal((await request({ scope })).status, 200);
  assert.equal((await viewRequest({ db: s.local.reader, actor: 'someone-else', owner: 'owner-sub', access: async () => true, query: { scope } })).status, 403);
  s.access.allowed = false;
  assert.equal((await request({ scope })).status, 403, 'no stored page after access is lost');
  s.access.allowed = true;
  assert.equal((await request({ scope, run: 'an-older-run' })).status, 409);
  assert.equal((await request({ scope: { ...scope, topicId: 0 } })).status, 400);
});

test('a rebuild from authorized confirmed evidence in an empty database shows the same results', async () => {
  const s = setup();
  const scopes = [directory(), publications(7), publications(9)];
  s.source.complete('d', scopes[0], [{ id: 7 }, { id: 9 }]);
  s.source.complete('p7', scopes[1], ids(1, 9));
  s.source.complete('p9', scopes[2], ids(20, 25));
  for (const [id, scope] of [['d', scopes[0]], ['p7', scopes[1]], ['p9', scopes[2]]]) await s.importer.importScope({ operationId: id, scope });
  const rebuilt = localD1({ migrations, queriesPerInvocation: 1000 });
  const importer = collectionImporter({ db: rebuilt.db, evidence: (id, input) => s.source.evidence(id, input), access: async () => true });
  for (const [id, scope] of [['d', scopes[0]], ['p7', scopes[1]], ['p9', scopes[2]]]) await importer.importScope({ operationId: id, scope });
  for (const scope of scopes) assert.deepEqual(await visible(rebuilt.db, scope), await visible(s.db, scope));
  assert.deepEqual(await coverage(rebuilt.reader), await coverage(s.local.reader));
});

test('retention: abandoned and superseded snapshots are pruned only after the successor is reconciled', async () => {
  const s = setup();
  const scope = publications(7);
  for (const items of [ids(1, 6), ids(1, 7)]) {
    s.source.complete('op-1', scope, items);
    await s.importer.importScope({ operationId: 'op-1', scope });
  }
  s.source.complete('op-1', scope, ids(1, 9));
  await s.make({ maxPagesPerCall: 1 }).importScope({ operationId: 'op-1', scope });
  s.source.partial('op-1');
  s.tick(200_000);
  await s.importer.importScope({ operationId: 'op-1', scope }); // stale: the staging run is abandoned
  const before = await s.db.prepare('SELECT count(*) AS n FROM snapshot_item').first('n');
  const { removed } = await s.importer.pruneSnapshots({ limit: 1000 });
  assert.equal(removed, 6, 'only the previously reconciled superseded generation');
  assert.equal(await s.db.prepare('SELECT count(*) AS n FROM snapshot_item').first('n'), before - removed);
  assert.deepEqual(await visible(s.db, scope), ids(1, 7).map(item => item.id));
  assert.ok(await s.db.prepare('SELECT count(*) AS n FROM import_run').first('n') >= 3, 'runs and outcomes are kept');
});

test('budgets: every statement within D1 parameter and size limits; queries per page within the Free invocation limit', async () => {
  const local = localD1({ migrations, queriesPerInvocation: 50 });
  const source = evidenceSource({ perPage: 60 });
  const scope = publications(7);
  source.complete('op-1', scope, Array.from({ length: 600 }, (_, i) => ({ id: i + 1, filename: 'F'.repeat(90) })));
  const importer = collectionImporter({ db: local.db, evidence: (id, input) => source.evidence(id, input), access: async () => true,
    maxPagesPerCall: 1 });
  let outcome;
  let invocations = 0;
  do {
    local.invocation();
    invocations++;
    outcome = (await importer.importScope({ operationId: 'op-1', scope })).outcome;
  } while (outcome === 'in_progress');
  assert.equal(outcome, 'published', 'each page fits in one Free-plan invocation (50 queries)');
  assert.equal(invocations, 10);
  assert.ok(local.metrics.maxBatchStatements <= 10);
  const events = await local.db.prepare("SELECT outcome FROM import_event WHERE outcome = 'reconciled'").all();
  assert.equal(events.results.length, 1);
});
