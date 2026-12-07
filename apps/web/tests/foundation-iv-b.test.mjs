// Foundation IV-B: computed interpretations, review services, identity resolution. Synthetic data only.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { collectionRequest } from '../convergence/collection.mjs';
import { collectionImporter, scopeKey } from '../convergence/importer.mjs';
import { meteredDb } from '../convergence/ingestion.mjs';
import { scopePage } from '../convergence/view.mjs';
import { localD1 } from '../convergence/testing/local-d1.mjs';
import { annotationProvider, displayMeta, materializePage } from '../convergence/recognition/project.mjs';
import { recognizeScope, storeCatalog } from '../convergence/recognition/recognize.mjs';
import { decideBatch, deferItem, reviewGroupItems, reviewItem, reviewQueueGroups } from '../convergence/recognition/review.mjs';
import { decide, fieldHistory } from '../convergence/recognition/store.mjs';

const migrations = join(import.meta.dirname, '..', 'convergence', 'migrations');
const owner = 'owner@example.invalid';
const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 };
const key = scopeKey(scope);
const other = { kind: 'publications', origin: 'primary', channelId: '42', topicId: 9 };
const otherKey = scopeKey(other);
const works = [
  { workKey: 'work:skies', sourceScope: key, provenance: 'fixture', category: 'series', year: 2018, seasons: 3,
    titles: [{ text: 'Synthetic Skies', kind: 'english' }, { text: 'Gousei no Sora', kind: 'romanized' }, { text: '合成の空', kind: 'original' }] },
  { workKey: 'work:harbor-2009', sourceScope: key, provenance: 'fixture', category: 'series', year: 2009, titles: [{ text: 'Silent Harbor', kind: 'english' }] },
  { workKey: 'work:harbor-2021', sourceScope: key, provenance: 'fixture', category: 'series', year: 2021, titles: [{ text: 'Silent Harbor', kind: 'english' }] },
  { workKey: 'work:lantern', sourceScope: key, provenance: 'fixture', category: 'series', titles: [{ text: 'Crimson Lantern', kind: 'english' }] },
  { workKey: 'work:lantern-movie', sourceScope: key, provenance: 'fixture', category: 'movie', titles: [{ text: 'Crimson Lantern', kind: 'english' }] },
  { workKey: 'work:secret', sourceScope: otherKey, provenance: 'fixture', category: 'series', titles: [{ text: 'Hidden Meridian', kind: 'english' }] },
];
export const library = [
  [101, '[Kumo-Subs] Synthetic Skies - 07 [1080p].mkv'], [102, 'Synthetic Skies S02E05 (30).mkv'], [103, 'Silent Harbor - 05.mkv'],
  [104, 'Crimson Lantern The Movie [BD].mkv'], [105, 'Unknown Words - 03.mkv'], [106, 'Hidden Meridian - 01.mkv'], [107, '05.mkv'],
  [110, 'Silent Harbor - 06.mkv'], [111, 'Silent Harbor - 07.mkv'],
];

function source() {
  const store = new Map();
  return {
    complete(operationId, target, items) {
      const runId = crypto.randomUUID();
      store.set(scopeKey(target), { runId, items });
    },
    evidence: async (operationId, { scope: target, page = 0, watermark } = {}) => {
      const entry = store.get(scopeKey(target));
      const mark = { runId: entry.runId, generation: 1, head: 'a'.repeat(64), completedAt: 1 };
      if (watermark && watermark.runId !== mark.runId) return { stale: true };
      return { format: 'rhea-inventory-evidence-v2', scope: { ...target }, watermark: mark, coverage: 'verified', count: entry.items.length, pages: 1, page,
        next: null, occurrences: entry.items.map(([messageId, filename]) => ({ origin: target.origin, channelId: target.channelId, topicId: target.topicId,
          messageId, kind: 'document', filename, sizeBytes: 1000 + messageId })) };
    },
  };
}

export async function setup({ mode = 'computed' } = {}) {
  const local = localD1({ migrations, queriesPerInvocation: 1e9 });
  const db = local.db;
  for (const target of [key, otherKey]) {
    await db.prepare('INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, 1, ?)').bind(target, owner).run();
  }
  const evidence = source();
  let clock = 10_000;
  const now = () => ++clock;
  const importer = collectionImporter({ db, evidence: (op, options) => evidence.evidence(op, { scope, ...options }), access: async () => true, now });
  const publish = async items => {
    evidence.complete('op', scope, items);
    assert.equal((await importer.importScope({ operationId: 'op', scope })).outcome, 'published');
  };
  let allowed = true;
  const authorize = Object.assign(async () => allowed, { sources: async () => new Set([key]) });
  const recognize = (extra = {}) => recognizeScope({ db, scope, authorize, owner, now, mode, ...extra });
  const q = sql => local.sqlite.prepare(sql).all().map(row => ({ ...row }));
  const count = table => local.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  await storeCatalog(db, works, { owner, now: 1 });
  const items = async () => (await scopePage(db, scope)).items;
  const materialized = async (sources = new Set([key])) => materializePage(db, { scope, items: await items(), authorized: true, sources });
  const context = (principal = 'alice', extra = {}) => ({ owner, principal, authorized: async () => allowed, now, sources: new Set([key]), ...extra });
  return { local, db, publish, recognize, q, count, now, items, materialized, context, deny: () => { allowed = false; }, allow: () => { allowed = true; } };
}

const metaOf = fields => Object.fromEntries([...fields].map(([message, value]) => [message, displayMeta(value)]).sort((a, b) => a[0] - b[0]));

// ---- Stage II: compute interpretations, persist decisions ----------------------------------------------------

test('computed mode publishes exactly what persisted mode publishes, for full and restricted alias sources', async () => {
  const persisted = await setup({ mode: 'persisted' });
  const computed = await setup();
  for (const s of [persisted, computed]) {
    await s.publish(library);
    assert.equal((await s.recognize()).outcome, 'completed');
  }
  assert.deepEqual(metaOf(await computed.materialized()), metaOf(await persisted.materialized()));
  assert.deepEqual(metaOf(await computed.materialized(new Set())), metaOf(await persisted.materialized(new Set())),
    'no authorized alias source: work, alias and release withheld in both');
  assert.equal(computed.count('annotation') + computed.count('annotation_decision') + computed.count('annotation_head') +
    computed.count('recognition_candidate') + computed.count('occurrence_attribute'), 0, 'computed recognition stores no assertion rows');
  assert.equal(computed.count('recognition_input'), library.length);
  assert.ok(persisted.count('annotation') > library.length);
  // Not reconciled, not authorized: nothing, as in IV-A.
  computed.local.sqlite.prepare('UPDATE scope SET history_run = NULL').run();
  assert.equal((await computed.materialized()).size, 0);
});

test('initial computed recognition writes one logical row per occurrence plus bounded per-batch bookkeeping', async () => {
  const s = await setup();
  const many = Array.from({ length: 300 }, (_, i) => [1000 + i, library[i % library.length][1].replace('.mkv', ` v${i}.mkv`)]);
  await s.publish(many);
  const meter = meteredDb(s.db);
  const result = await recognizeScope({ db: meter.db, scope, authorize: Object.assign(async () => true, { sources: async () => new Set([key]) }), owner,
    now: s.now, budget: { dailyRows: 1e9, reserve: 0 } });
  assert.equal(result.outcome, 'completed');
  // SQLite changes on the stand-in (no index entries): input rows + one revision bump and one budget update per batch
  // + run start/finish + budget_day creation.
  // Pages of the published view are 100 items; each page is one atomic batch with one revision bump and one budget update.
  const pages = Math.ceil(many.length / 100);
  assert.ok(meter.totals.rowsWritten <= many.length + 2 * pages + 6, JSON.stringify(meter.totals));
  assert.equal(s.count('recognition_input'), many.length);
});

test('a reviewer decides on a computed head: materialized atomically, CAS, stale tabs, retries and rejections', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const item = await reviewItem(s.db, key, 101, s.context());
  assert.equal(item.fields.work.head.computed, true);
  assert.equal(item.fields.work.head.value, 'work:skies');
  const seen = item.fields.work.head.decision;
  const base = { scopeKey: key, messageId: 101, field: 'work' };
  const a = await decide(s.db, { ...base, expected: seen, action: 'confirm', annotationId: item.fields.work.head.annotation, decisionId: 'dec:a-1' }, s.context());
  assert.equal(a.outcome, 'applied', JSON.stringify(a));
  // The recognizer head was materialized first, so history shows recognizer -> confirm with a causal sequence.
  const history = await fieldHistory(s.db, key, 101, 'work', s.context());
  assert.deepEqual(history.map(entry => [entry.kind, entry.origin]), [['recognizer', 'causal'], ['confirm', 'causal']]);
  assert.equal(history[1].previous, seen);
  // A second tab that saw the computed head now conflicts.
  assert.deepEqual(await decide(s.db, { ...base, expected: seen, action: 'reject', annotationId: item.fields.work.head.annotation, decisionId: 'dec:b-1' },
    s.context('bob')), { error: 'conflict' });
  // Lost response: replay.
  assert.deepEqual(await decide(s.db, { ...base, expected: seen, action: 'confirm', annotationId: item.fields.work.head.annotation, decisionId: 'dec:a-1' },
    s.context()), { outcome: 'applied', replay: true, decision: a.decision });
  assert.equal((await s.materialized()).get(101).work.state, 'confirmed');
  // A reviewer without the alias source cannot act on (or even recompute) the computed head.
  const plain = await reviewItem(s.db, key, 102, s.context('carol', { sources: new Set() }));
  assert.equal(plain.fields.work, undefined);
  const full = await reviewItem(s.db, key, 102, s.context());
  assert.deepEqual(await decide(s.db, { ...base, messageId: 102, expected: full.fields.work.head.decision, action: 'confirm',
    annotationId: full.fields.work.head.annotation, decisionId: 'dec:c-1' }, s.context('carol', { sources: new Set() })), { error: 'conflict' });
  // Reject an ambiguous alternative of a homonym, then confirm the other: never regenerated from the same evidence.
  const harbor = await reviewItem(s.db, key, 103, s.context());
  assert.equal(harbor.fields.work.head.state, 'ambiguous');
  assert.equal(harbor.fields.work.alternatives.length, 1);
  const wrong = harbor.fields.work.alternatives[0];
  const r = await decide(s.db, { scopeKey: key, messageId: 103, field: 'work', expected: harbor.fields.work.head.decision, action: 'reject',
    annotationId: wrong.annotation, decisionId: 'dec:r-1', reason: 'other year' }, s.context());
  assert.equal(r.outcome, 'applied', JSON.stringify(r));
  s.local.sqlite.prepare("UPDATE recognition_input SET alias_digest = 'stale'").run();
  await s.recognize();
  const after = await reviewItem(s.db, key, 103, s.context());
  assert.deepEqual(after.fields.work.rejected, [wrong.value]);
  assert.equal(after.fields.work.head.human, true, 'the rejection stays the head; the recognizer never replaces it');
});

test('a catalog change between reading and deciding is a conflict; human decisions get a re-evaluation marker, never a replacement', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const item = await reviewItem(s.db, key, 105, s.context());
  assert.equal(item.fields.work, undefined, 'no candidate for "Unknown Words" yet');
  const episode = item.fields.episode.head;
  // An alias that reaches this title makes the reviewer's computation stale: conflict, nothing written.
  await storeCatalog(s.db, [{ workKey: 'work:words', sourceScope: key, provenance: 'fixture', titles: [{ text: 'Unknown Words', kind: 'english' }] }], { owner, now: 2 });
  const decisions = s.count('annotation_decision');
  assert.deepEqual(await decide(s.db, { scopeKey: key, messageId: 105, field: 'episode', expected: episode.decision, action: 'confirm',
    annotationId: episode.annotation, decisionId: 'dec:e-1' }, s.context()), { error: 'conflict' }, 'the computation the reviewer saw is not current');
  assert.equal(s.count('annotation_decision'), decisions);
  await s.recognize();
  // An unrelated alias change leaves the computed head identical: the decision applies to exactly what was seen.
  const words = await reviewItem(s.db, key, 105, s.context());
  await storeCatalog(s.db, [{ workKey: 'work:other', sourceScope: key, provenance: 'fixture', titles: [{ text: 'Unrelated Title', kind: 'english' }] }], { owner, now: 2 });
  assert.equal((await decide(s.db, { scopeKey: key, messageId: 105, field: 'work', expected: words.fields.work.head.decision, action: 'confirm',
    annotationId: words.fields.work.head.annotation, decisionId: 'dec:e-3' }, s.context())).outcome, 'applied');
  const fresh = await reviewItem(s.db, key, 101, s.context());
  const corrected = await decide(s.db, { scopeKey: key, messageId: 101, field: 'episode', expected: fresh.fields.episode.head.decision, action: 'correct',
    value: 8, candidate: 'candidate:manual', run: fresh.run, seq: fresh.seq, decisionId: 'dec:e-2' }, s.context());
  assert.equal(corrected.outcome, 'applied', JSON.stringify(corrected));
  // The rules still read 7, but 7 is now rejected on this evidence: no re-evaluation, the correction stands.
  let fields = await s.materialized();
  assert.equal(fields.get(101).episode.value, 8);
  assert.equal(fields.get(101).episode.reevaluation, undefined);
  // A confirmation followed by an alias change that makes the rules propose another work: marker, not replacement.
  const skies = await reviewItem(s.db, key, 102, s.context());
  await decide(s.db, { scopeKey: key, messageId: 102, field: 'work', expected: skies.fields.work.head.decision, action: 'confirm',
    annotationId: skies.fields.work.head.annotation, decisionId: 'dec:w-1' }, s.context());
  await storeCatalog(s.db, [{ workKey: 'work:a-skies-remake', sourceScope: key, provenance: 'fixture', category: 'series', year: 2030,
    titles: [{ text: 'Synthetic Skies', kind: 'original' }] }], { owner, now: 3 });
  await s.recognize();
  fields = await s.materialized();
  assert.equal(fields.get(102).work.value, 'work:skies');
  assert.equal(fields.get(102).work.state, 'confirmed');
  assert.equal(fields.get(102).work.reevaluation, 'available');
  assert.deepEqual(displayMeta(fields.get(102)).reevaluation, ['work']);
  const marker = JSON.parse(s.q('SELECT reevaluation FROM recognition_input WHERE message_id = 102')[0].reevaluation);
  assert.equal(marker[0].field, 'work');
  assert.equal(marker[0].decided, 'work:skies');
  const reviewed = await reviewItem(s.db, key, 102, s.context());
  assert.equal(reviewed.fields.work.reevaluation.status, 'reevaluation_available');
  assert.equal(reviewed.fields.work.head.human, true);
});

test('migration from persisted IV-A rows to computed keeps human decisions and publishes the same view', async () => {
  const s = await setup({ mode: 'persisted' });
  await s.publish(library);
  await s.recognize();
  const head = s.q("SELECT h.decision_id, d.annotation_id FROM annotation_head h JOIN annotation_decision d USING (decision_id) WHERE h.message_id = 101 AND h.field = 'work'")[0];
  assert.equal((await decide(s.db, { scopeKey: key, messageId: 101, field: 'work', expected: head.decision_id, action: 'confirm',
    annotationId: head.annotation_id, decisionId: 'dec:m-1' }, s.context())).outcome, 'applied');
  const before = metaOf(await s.materialized());
  const rows = ['annotation', 'annotation_decision', 'annotation_rejection'].map(s.count);
  const migrated = await s.recognize({ mode: 'computed' });
  assert.equal(migrated.recognized, library.length, 'every persisted input is reprocessed once in computed mode');
  assert.deepEqual(metaOf(await s.materialized()), before, 'equivalent results before and after the change');
  assert.deepEqual(['annotation', 'annotation_decision', 'annotation_rejection'].map(s.count), rows, 'no evidence, decision or history removed');
  assert.equal(s.count("annotation_head WHERE human = 0"), 0, 'legacy recognizer heads withdrawn (recorded as transitions)');
  assert.equal(s.count("annotation_head WHERE human = 1"), 1);
  assert.ok(s.count('review_transition WHERE successor IS NULL') > 0);
  assert.equal((await s.recognize({ mode: 'computed' })).recognized, 0, 'idempotent');
});

test('the Cloud collection uses computed fields and an alias change ends searches started before it', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const options = { actor: owner, owner, db: s.db, membership: async () => true, secret: 'S'.repeat(43), enabled: true, scopes: [scope],
    annotations: annotationProvider(s.db, { sources: async () => new Set([key]) }), pageSize: 2 };
  const page = await (await collectionRequest(new Request('https://cloud.test/collection?q=s'), options)).json();
  const all = await (await collectionRequest(new Request('https://cloud.test/collection'), options)).json();
  assert.equal(all.items.find(item => item.key.endsWith(':101')).title, 'Synthetic Skies');
  assert.equal(all.items.find(item => item.key.endsWith(':103')).identity, 'ambiguous');
  assert.ok(!JSON.stringify(all).includes('Hidden Meridian Secret'));
  await storeCatalog(s.db, [{ workKey: 'work:words', sourceScope: key, provenance: 'fixture', titles: [{ text: 'Unknown Words', kind: 'english' }] }], { owner, now: 2 });
  if (page.next) {
    const next = await (await collectionRequest(new Request('https://cloud.test/collection?' + new URLSearchParams({ q: 's', cursor: page.next })), options)).json();
    assert.equal(next.state, 'changed');
  }
});

// ---- Stage IV: review queue, deferral and batch decisions ----------------------------------------------------

test('the review queue groups by title, largest first, honours deferrals and paginates', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const queue = await reviewQueueGroups(s.db, key, s.context());
  assert.equal(queue.groups[0].title, 'silent harbor');
  assert.equal(queue.groups[0].count, 3, 'one homonym decision can settle three occurrences');
  assert.deepEqual(queue.groups[0].reasons, ['ambiguity']);
  assert.deepEqual((await reviewGroupItems(s.db, key, 'silent harbor', s.context())).map(item => item.message), [103, 110, 111]);
  const paged = await reviewQueueGroups(s.db, key, s.context(), { limit: 1 });
  assert.equal(paged.groups.length, 1);
  if (paged.next) assert.notEqual((await reviewQueueGroups(s.db, key, s.context(), { limit: 1, after: paged.next })).groups[0]?.title, 'silent harbor');
  const deferred = await deferItem(s.db, { scopeKey: key, messageId: 103, until: s.now() + 60_000, clientKey: 'def:later-1' }, s.context());
  assert.equal(deferred.outcome, 'deferred');
  assert.equal((await deferItem(s.db, { scopeKey: key, messageId: 103, until: deferred.until ?? 0, clientKey: 'def:later-1' }, s.context())).error, 'invalid_request');
  assert.equal((await reviewQueueGroups(s.db, key, s.context())).groups[0].count, 2);
  s.deny();
  assert.deepEqual(await reviewQueueGroups(s.db, key, s.context()), { error: 'denied' });
});

test('a batch decision keeps per-item CAS and reports applied, conflicting and unexecuted items separately', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const items = [];
  for (const message of [103, 110, 111]) {
    const item = await reviewItem(s.db, key, message, s.context());
    const choice = [item.fields.work.head, ...item.fields.work.alternatives].find(entry => entry.value === 'work:harbor-2021');
    items.push({ messageId: message, field: 'work', expected: item.fields.work.head.decision, action: 'confirm', annotationId: choice.annotation });
  }
  // Someone decides 110 first in another tab: that item conflicts, the others apply.
  await decide(s.db, { scopeKey: key, ...items[1], action: 'confirm', decisionId: 'dec:other-tab' }, s.context('bob'));
  const report = await decideBatch(s.db, { scopeKey: key, batchKey: 'harbor-2021', items }, s.context());
  assert.equal(report.outcome, 'partial');
  assert.deepEqual(report.applied.map(item => item.messageId), [103, 111]);
  assert.deepEqual(report.conflicts.map(item => item.messageId), [110]);
  // Retrying the whole batch (lost response) replays the applied items and still reports the conflict.
  const again = await decideBatch(s.db, { scopeKey: key, batchKey: 'harbor-2021', items }, s.context());
  assert.ok(again.applied.every(item => item.replay));
  assert.equal(again.outcome, 'partial');
  // Quota exhaustion stops the rest; nothing is presented as done.
  const fresh = await reviewItem(s.db, key, 102, s.context());
  const tight = await decideBatch(s.db, { scopeKey: key, batchKey: 'tight-1', items: [{ messageId: 102, field: 'work', expected: fresh.fields.work.head.decision,
    action: 'confirm', annotationId: fresh.fields.work.head.annotation }, { messageId: 101, field: 'work', expected: null, action: 'confirm', annotationId: 'x' }] },
    s.context('alice', { budget: { dailyRows: 1, reserve: 0 } }));
  assert.equal(tight.outcome, 'stopped');
  assert.equal(tight.stoppedBy, 'waiting_quota');
  assert.equal(tight.notExecuted.length, 2);
  assert.equal((await decideBatch(s.db, { scopeKey: key, batchKey: 'x', items })).error, 'invalid_request');
  assert.equal((await decideBatch(s.db, { scopeKey: key, batchKey: 'big-1', items: Array(101).fill(items[0]) }, s.context())).error, 'invalid_request');
});

test('suggestions learned from decisions help review but never decide, and respect rejections', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const first = await reviewItem(s.db, key, 103, s.context());
  const choice = [first.fields.work.head, ...first.fields.work.alternatives].find(entry => entry.value === 'work:harbor-2009');
  await decide(s.db, { scopeKey: key, messageId: 103, field: 'work', expected: first.fields.work.head.decision, action: 'confirm',
    annotationId: choice.annotation, decisionId: 'dec:learn-1' }, s.context());
  const next = await reviewItem(s.db, key, 110, s.context());
  assert.deepEqual(next.suggestions, [{ work: 'work:harbor-2009', confirmations: 1, basis: 'human_decisions' }]);
  assert.equal(next.fields.work.head.state, 'ambiguous', 'the suggestion changes nothing by itself');
  // Rejected on 110's own evidence: no longer suggested there.
  const alternative = [next.fields.work.head, ...next.fields.work.alternatives].find(entry => entry.value === 'work:harbor-2009');
  await decide(s.db, { scopeKey: key, messageId: 110, field: 'work', expected: next.fields.work.head.decision, action: 'reject',
    annotationId: alternative.annotation, decisionId: 'dec:learn-2' }, s.context());
  assert.deepEqual((await reviewItem(s.db, key, 110, s.context())).suggestions, []);
  // A caller not authorized for the scope learns nothing.
  assert.deepEqual(await reviewItem(s.db, key, 110, s.context('mallory', { authorized: async () => false })), { error: 'denied' });
});

// ---- Stage III / V: logical identity, numbering, releases, correspondence, coverage ---------------------------

import { entityView, logicalDecision, resolveEntity } from '../convergence/resolution/registry.mjs';
import { convert, currentEntries, decideNumbering, numberingProposals, toSeasonEpisode } from '../convergence/resolution/numbering.mjs';
import { confirmReleaseVersion, declaredVersion, groupReleases, releaseKey, releaseVersions } from '../convergence/resolution/releases.mjs';
import { correspondenceCandidates, correspondencesOf, decideCorrespondence } from '../convergence/resolution/correspondence.mjs';
import { availability, originCoverage, seasonCoverage } from '../convergence/resolution/coverage.mjs';

async function confirmWork(s, message, work, clientKey) {
  const item = await reviewItem(s.db, key, message, s.context());
  const choice = [item.fields.work.head, ...item.fields.work.alternatives].find(entry => entry.value === work);
  const result = await decide(s.db, { scopeKey: key, messageId: message, field: 'work', expected: item.fields.work.head.decision, action: 'confirm',
    annotationId: choice.annotation, decisionId: clientKey }, s.context());
  assert.equal(result.outcome, 'applied', JSON.stringify(result));
  return result.decision;
}

test('promotion needs a human confirmation of that work on a current occurrence; homonyms stay distinct', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const provisional = (await reviewItem(s.db, key, 101, s.context())).fields.work.head.decision;
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', basis: { messageId: 101, decision: provisional },
    clientKey: 'lgd:p-0' }, s.context())).error, 'not_confirmed', 'a provisional recognition never promotes');
  const confirmed = await confirmWork(s, 101, 'work:skies', 'dec:p-1');
  const promoted = await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', attributes: { category: 'series' },
    basis: { messageId: 101, decision: confirmed }, clientKey: 'lgd:p-1' }, s.context());
  assert.equal(promoted.outcome, 'applied');
  assert.deepEqual(await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', attributes: { category: 'series' },
    basis: { messageId: 101, decision: confirmed }, clientKey: 'lgd:p-1' }, s.context()), { outcome: 'applied', replay: true, decision: promoted.decision });
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', basis: { messageId: 101, decision: confirmed },
    clientKey: 'lgd:p-2' }, s.context())).error, 'conflict', 'already registered');
  // Same title, two works: each needs its own confirmed basis; neither is merged by title.
  const a = await confirmWork(s, 103, 'work:harbor-2009', 'dec:h-1');
  const b = await confirmWork(s, 110, 'work:harbor-2021', 'dec:h-2');
  for (const [entityId, basis, clientKey] of [['work:harbor-2009', { messageId: 103, decision: a }, 'lgd:h-1'], ['work:harbor-2021', { messageId: 110, decision: b }, 'lgd:h-2']]) {
    assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId, op: 'promote', kind: 'work', basis, clientKey }, s.context())).outcome, 'applied');
  }
  assert.equal((await resolveEntity(s.db, 'work:harbor-2021', new Set([key]))).entity, 'work:harbor-2021');
  assert.equal((await entityView(s.db, 'work:skies', s.context('mallory', { authorized: async () => false }))).error, 'not_found');
});

test('merge, restore, reject, correct and split are CAS-protected decisions that keep every earlier state', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  for (const [message, work, n] of [[103, 'work:harbor-2009', 1], [110, 'work:harbor-2021', 2]]) {
    const decision = await confirmWork(s, message, work, 'dec:m-' + n);
    await logicalDecision(s.db, { scopeKey: key, entityId: work, op: 'promote', kind: 'work', basis: { messageId: message, decision }, clientKey: 'lgd:m-' + n }, s.context());
  }
  const merge = { scopeKey: key, entityId: 'work:harbor-2021', op: 'merge', target: 'work:harbor-2009', expectedVersion: 1, clientKey: 'lgd:merge-1', reason: 'same series' };
  const merged = await logicalDecision(s.db, merge, s.context());
  assert.equal(merged.state, 'merged');
  assert.deepEqual(await logicalDecision(s.db, { ...merge, clientKey: 'lgd:merge-2' }, s.context('bob')), { error: 'conflict' }, 'stale version');
  assert.deepEqual((await resolveEntity(s.db, 'work:harbor-2021', new Set([key]))).path, ['work:harbor-2021', 'work:harbor-2009']);
  assert.equal((await resolveEntity(s.db, 'work:harbor-2021', new Set())).entity, 'work:harbor-2021', 'a merge from an unauthorized scope is not followed');
  // The reverse merge cannot form a cycle: the target is no longer active.
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2009', op: 'merge', target: 'work:harbor-2021', expectedVersion: 1,
    clientKey: 'lgd:merge-3' }, s.context())).error, 'conflict');
  const restored = await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2021', op: 'restore', expectedVersion: 2, clientKey: 'lgd:restore-1' }, s.context());
  assert.equal(restored.state, 'active');
  assert.equal((await resolveEntity(s.db, 'work:harbor-2021', new Set([key]))).entity, 'work:harbor-2021');
  const corrected = await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2021', op: 'correct', attributes: { year: 2021 }, expectedVersion: 3,
    clientKey: 'lgd:correct-1' }, s.context());
  assert.equal(corrected.version, 4);
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2021', op: 'correct', attributes: { rating: 5 }, expectedVersion: 4,
    clientKey: 'lgd:correct-2' }, s.context())).error, 'invalid_request', 'unknown attributes are never stored');
  const view = await entityView(s.db, 'work:harbor-2021', s.context());
  assert.deepEqual(view.history.map(entry => entry.op), ['promote', 'merge', 'restore', 'correct']);
  // While merged, the Cloud grouped 110 under the surviving work; after the restore it is its own work again.
  const provider = annotationProvider(s.db, { sources: async () => new Set([key]) });
  const page = async () => provider.forPage({ scope }, await s.items());
  assert.equal((await page()).get(110).workKey, 'work:harbor-2021');
  await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2021', op: 'merge', target: 'work:harbor-2009', expectedVersion: 4, clientKey: 'lgd:merge-9' }, s.context());
  assert.equal((await page()).get(110).workKey, 'work:harbor-2009');
  await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2021', op: 'restore', expectedVersion: 5, clientKey: 'lgd:restore-9' }, s.context());
  assert.equal((await page()).get(110).workKey, 'work:harbor-2021');
  assert.equal(view.attributes.year, 2021);
  assert.equal(view.history[2].payload.unmerged, 'work:harbor-2009');
  // Split: a new entity, then each occurrence moves by its own CAS-protected correction.
  const split = await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2009', op: 'split', into: 'work:harbor-2009-ova', attributes: { category: 'ova' },
    occurrences: [{ messageId: 103 }], expectedVersion: 1, clientKey: 'lgd:split-1' }, s.context());
  assert.equal(split.outcome, 'applied');
  const item = await reviewItem(s.db, key, 103, s.context());
  const moved = await decideBatch(s.db, { scopeKey: key, batchKey: 'split-1', items: split.plan.map(step => ({ ...step, expected: item.fields.work.head.decision,
    candidate: 'candidate:split', run: item.run, seq: item.seq })) }, s.context());
  assert.equal(moved.outcome, 'complete', JSON.stringify(moved));
  assert.equal((await s.materialized()).get(103).work.value, 'work:harbor-2009-ova');
  assert.deepEqual((await entityView(s.db, 'work:harbor-2009-ova', s.context())).history.map(entry => [entry.op, entry.payload.splitFrom]), [['promote', 'work:harbor-2009']]);
  const rejected = await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2009-ova', op: 'reject', expectedVersion: 1, clientKey: 'lgd:rej-1' }, s.context());
  assert.equal(rejected.state, 'rejected');
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:harbor-2009-ova', op: 'restore', expectedVersion: 2, clientKey: 'lgd:res-2' }, s.context())).state, 'active');
});

test('aliases bind only from authorized sources and keep their rules version', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const decision = await confirmWork(s, 101, 'work:skies', 'dec:al-1');
  await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', basis: { messageId: 101, decision }, clientKey: 'lgd:al-0' }, s.context());
  const ids = s.q("SELECT alias_id, source_scope FROM recognition_alias ORDER BY alias_id");
  const own = ids.filter(row => row.source_scope === key && s.q(`SELECT work_key FROM recognition_alias WHERE alias_id = '${row.alias_id}'`)[0].work_key === 'work:skies');
  const foreign = ids.find(row => row.source_scope === otherKey);
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'alias', aliasIds: [foreign.alias_id], expectedVersion: 1, clientKey: 'lgd:al-1' },
    s.context())).error, 'not_found', 'an alias from an unauthorized forum is indistinguishable from a missing one');
  assert.equal((await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'alias', aliasIds: own.map(row => row.alias_id), expectedVersion: 1,
    clientKey: 'lgd:al-2' }, s.context())).outcome, 'applied');
  const view = await entityView(s.db, 'work:skies', s.context());
  assert.deepEqual(view.aliases.map(alias => alias.kind).sort(), ['english', 'original', 'romanized']);
  assert.ok(view.aliases.every(alias => alias.rules === 'rules-1'));
  assert.deepEqual((await entityView(s.db, 'work:skies', s.context('alice', { sources: new Set() }))).aliases, [], 'aliases are shown only from authorized sources');
});

test('numbering: proposals are never conversions; confirmed entries convert absolute numbers, including season zero and fractions', async () => {
  const proposals = numberingProposals([{ messageId: 1, season: 2, episode: 5, absoluteEpisode: 30 }, { messageId: 2, season: 2, episode: 6, absoluteEpisode: 31 },
    { messageId: 3, season: 3, episode: 1, absoluteEpisode: 40 }, { messageId: 4, season: 3, episode: 2, absoluteEpisode: 45 }]);
  assert.deepEqual(proposals[0], { state: 'proposed', scheme: 'absolute', season: 2, first: 30, last: 31, firstEpisode: 5, evidence: [1, 2] });
  assert.equal(proposals[1].state, 'numbering_inconsistent');
  assert.deepEqual(convert([], 30), { state: 'numbering_unconfirmed' }, 'no default season or offset');
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const decision = await confirmWork(s, 102, 'work:skies', 'dec:n-1');
  await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', basis: { messageId: 102, decision }, clientKey: 'lgd:n-0' }, s.context());
  const confirmed = await decideNumbering(s.db, { scopeKey: key, workId: 'work:skies', expectedVersion: 1, clientKey: 'lgd:n-1',
    entry: { scheme: 'absolute', first: 26, last: 50, season: 2, firstEpisode: 1, state: 'confirmed', evidence: { messages: [102] } } }, s.context());
  assert.equal(confirmed.outcome, 'applied', JSON.stringify(confirmed));
  assert.deepEqual(await toSeasonEpisode(s.db, 'work:skies', 30), { state: 'confirmed', season: 2, episode: 5, entry: (await currentEntries(s.db, 'work:skies'))[0].entry });
  assert.equal((await toSeasonEpisode(s.db, 'work:skies', 30.5)).episode, 5.5);
  assert.equal((await toSeasonEpisode(s.db, 'work:skies', 51)).state, 'numbering_unconfirmed');
  await decideNumbering(s.db, { scopeKey: key, workId: 'work:skies', expectedVersion: 2, clientKey: 'lgd:n-2',
    entry: { scheme: 'special', first: 1, last: 2, season: 0, firstEpisode: 1, label: 'OVA', state: 'confirmed', evidence: { messages: [] } } }, s.context());
  assert.deepEqual(await toSeasonEpisode(s.db, 'work:skies', 2, 'special'), { state: 'confirmed', season: 0, episode: 2, label: 'OVA',
    entry: (await currentEntries(s.db, 'work:skies', 'special'))[0].entry });
  // A rejection supersedes the entry: conversion is unconfirmed again, history keeps both.
  const [entry] = await currentEntries(s.db, 'work:skies', 'absolute');
  await decideNumbering(s.db, { scopeKey: key, workId: 'work:skies', expectedVersion: 3, clientKey: 'lgd:n-3',
    entry: { scheme: 'absolute', first: 26, last: 50, season: 2, firstEpisode: 1, state: 'rejected', supersedes: entry.entry, evidence: { reason: 'recap episode' } } }, s.context());
  assert.equal((await toSeasonEpisode(s.db, 'work:skies', 30)).state, 'numbering_unconfirmed');
  assert.equal(s.count('numbering_entry'), 3);
  assert.equal((await decideNumbering(s.db, { scopeKey: key, workId: 'work:skies', expectedVersion: 4, clientKey: 'lgd:n-4',
    entry: { scheme: 'absolute', first: 1, last: 12, state: 'confirmed', evidence: {} } }, s.context())).error, 'invalid_request', 'a season mapping needs season and episode');
});

test('releases: v2 is a version of the same release, A and B copies are one version, different groups stay distinct', async () => {
  const at = (messageId, group, version, scopeKey = key) => ({ scopeKey, messageId, work: 'work:skies', season: 1, episode: 7, group, resolution: '1080p',
    attributes: version ? [{ attribute: 'version', value: 'v' + version }] : [] });
  const releases = await groupReleases([at(1, 'Kumo-Subs'), at(2, 'Kumo-Subs', 2), at(3, 'Kumo-Subs', 2, otherKey), at(4, 'Nebula')]);
  assert.equal(releases.length, 2);
  const kumo = releases.find(entry => entry.group === 'Kumo-Subs');
  assert.deepEqual(kumo.versions.map(entry => [entry.version, entry.declared, entry.occurrences.length]), [[1, false, 1], [2, true, 2]]);
  assert.equal(kumo.release, await releaseKey({ work: 'work:skies', group: 'kumo-subs', resolution: '1080p' }));
  assert.deepEqual(declaredVersion([{ attribute: 'version', value: 'v2' }, { attribute: 'version', value: 'v3' }]), { declared: true, conflict: true, versions: [2, 3] });
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const decision = await confirmWork(s, 101, 'work:skies', 'dec:rl-1');
  await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', basis: { messageId: 101, decision }, clientKey: 'lgd:rl-0' }, s.context());
  const release = (await s.materialized()).get(101).release.value;
  const first = await confirmReleaseVersion(s.db, { scopeKey: key, workId: 'work:skies', release, version: 1, messageId: 101, clientKey: 'lgd:rl-1' }, s.context());
  assert.equal(first.outcome, 'applied', JSON.stringify(first));
  assert.equal((await confirmReleaseVersion(s.db, { scopeKey: key, workId: 'work:skies', release, version: 1, messageId: 101, clientKey: 'lgd:rl-2' }, s.context())).error,
    'conflict', 'a new release decision must name the version it saw');
  assert.deepEqual((await releaseVersions(s.db, release, new Set([key]))).map(entry => [entry.version, entry.occurrences.length, entry.latest]), [[1, 1, true]]);
  assert.deepEqual(await releaseVersions(s.db, release, new Set()), []);
  assert.equal((await entityView(s.db, release, s.context())).parent, 'work:skies');
});

test('cross-origin correspondence: computed candidates, human confirmation bound to both evidences and both authorizations', async () => {
  const a = [{ scopeKey: key, messageId: 1, filename: 'Synthetic Skies - 07.mkv', sizeBytes: 500 }, { scopeKey: key, messageId: 2, filename: 'X.mkv', sizeBytes: 900,
    meta: { work: 'work:skies', season: 1, episode: 8 } }];
  const b = [{ scopeKey: otherKey, messageId: 9, filename: 'synthetic skies - 07.mp4', sizeBytes: 500 }, { scopeKey: otherKey, messageId: 10, filename: 'other.mkv', sizeBytes: 500 },
    { scopeKey: otherKey, messageId: 11, filename: 'Y.mkv', sizeBytes: 901, meta: { work: 'work:skies', season: 1, episode: 8 } }];
  const { pairs } = correspondenceCandidates(a, b);
  assert.deepEqual(pairs[0].candidates.map(item => [item.b.messageId, item.level]), [[9, 'probable'], [10, 'possible']]);
  assert.deepEqual(pairs[1].candidates.map(item => [item.b.messageId, item.level, item.basis]), [[11, 'possible', ['identity']]], 'same episode, different size: only possible');
  assert.ok(pairs.every(pair => pair.confirmed === false));
  const s = await setup();
  await s.publish(library);
  // The other scope has no published view in this fixture: deciding needs both current occurrences.
  assert.equal((await decideCorrespondence(s.db, { a: { scopeKey: key, messageId: 101 }, b: { scopeKey: otherKey, messageId: 9 }, relation: 'same_file', state: 'confirmed',
    clientKey: 'cor:x-1' }, s.context())).error, 'evidence_changed');
  assert.equal((await decideCorrespondence(s.db, { a: { scopeKey: key, messageId: 101 }, b: { scopeKey: otherKey, messageId: 9 }, relation: 'same_file', state: 'confirmed',
    clientKey: 'cor:x-2' }, s.context('alice', { authorized: async (principal, scopeKey) => scopeKey === key }))).error, 'denied');
  // Within one scope (two files of A): confirmed, readable only with both sides visible.
  const done = await decideCorrespondence(s.db, { a: { scopeKey: key, messageId: 110 }, b: { scopeKey: key, messageId: 111 }, relation: 'different', state: 'confirmed',
    clientKey: 'cor:x-3' }, s.context());
  assert.equal(done.outcome, 'applied');
  assert.deepEqual((await correspondencesOf(s.db, { scopeKey: key, messageId: 110 }, s.context(), new Set([key]))).map(item => [item.other.messageId, item.relation]), [[111, 'different']]);
  // A rename of 111 invalidates the decision for reading (bound to evidence).
  await s.publish(library.map(([id, name]) => [id, id === 111 ? 'Silent Harbor - 07 (renamed).mkv' : name]));
  assert.deepEqual(await correspondencesOf(s.db, { scopeKey: key, messageId: 110 }, s.context(), new Set([key])), []);
});

test('missing episodes: a numeric gap is never absence; absence needs universe, numbering and a complete traversal; B never completes A', () => {
  assert.equal(seasonCoverage({ numberingConfirmed: false, observed: [1, 3] }).state, 'numbering_unconfirmed');
  const gap = seasonCoverage({ numberingConfirmed: true, observed: [1, 2, 5], traversal: { complete: true, verified: true } });
  assert.equal(gap.state, 'universe_unknown', 'an unknown season is not incomplete');
  assert.deepEqual(gap.missing, [3, 4]);
  assert.equal(gap.episodes[3], 'possibly_missing');
  assert.equal(gap.episodes[6], undefined, 'nothing is invented beyond the last observed number');
  const universe = { proven: true, episodes: [1, 2, 3, 4] };
  assert.equal(seasonCoverage({ universe, numberingConfirmed: true, observed: [1, 2], traversal: { complete: false, verified: true } }).state, 'partial_coverage');
  const proven = seasonCoverage({ universe, numberingConfirmed: true, observed: [1, 2], traversal: { complete: true, verified: true } });
  assert.equal(proven.state, 'incomplete_season');
  assert.equal(proven.episodes[3], 'absent');
  assert.equal(seasonCoverage({ universe: { proven: false, episodes: [1, 2, 3] }, numberingConfirmed: true, observed: [1], traversal: { complete: true, verified: true } })
    .episodes[3], undefined, 'an unproven universe is not used');
  const origins = originCoverage({ primary: { universe, numberingConfirmed: true, observed: [1, 2], traversal: { complete: true, verified: true } },
    backup: { universe, numberingConfirmed: true, observed: [1, 2, 3, 4], traversal: { complete: true, verified: true } } });
  assert.equal(origins.primary.state, 'incomplete_season');
  assert.deepEqual(origins.primary.availableElsewhere, { 3: ['backup'], 4: ['backup'] });
  assert.deepEqual(availability({ logical: true, observedAt: 5, accessible: null, lastCompleteTraversal: null }),
    { identity: 'registered', observation: 'observed', access: 'unknown', traversal: 'none', freshness: 'unknown', coverage: 'unknown' });
});

// ---- Stage VI: search over many authorized scopes ----------------------------------------------------------------

import { searchTitles } from '../convergence/recognition/search.mjs';

test('title search merges many authorized scopes with a pinned keyset cursor and only current evidence', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  // A second forum with its own published, recognized view.
  const second = source();
  second.complete('op', other, [[201, 'Silent Harbor - 01.mkv'], [202, 'Synthetic Skies - 01.mkv'], [203, 'Silent Harbor - 02.mkv']]);
  const importer = collectionImporter({ db: s.db, evidence: (op, options) => second.evidence(op, { scope: other, ...options }), access: async () => true, now: s.now });
  assert.equal((await importer.importScope({ operationId: 'op2', scope: other })).outcome, 'published');
  await recognizeScope({ db: s.db, scope: other, authorize: Object.assign(async () => true, { sources: async () => new Set([key, otherKey]) }), owner, now: s.now });
  const context = s.context('alice', { sources: new Set([key, otherKey]) });
  const seen = [];
  let cursor = null;
  do {
    const page = await searchTitles(s.db, { scopes: [key, otherKey], query: 'Silent', cursor, limit: 2 }, context);
    assert.equal(page.state, 'ok', JSON.stringify(page));
    seen.push(...page.items.map(item => item.scopeKey === key ? item.messageId : -item.messageId));
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(seen, [103, 110, 111, -201, -203], 'ordered by title, then scope, then message; nothing repeated or skipped');
  // A caller not authorized for one of the scopes gets nothing at all.
  assert.equal((await searchTitles(s.db, { scopes: [key, otherKey], query: 'Silent' }, s.context('bob', { authorized: async (p, scopeKey) => scopeKey === key }))).state, 'denied');
  // A decision after the first page ends the search.
  const first = await searchTitles(s.db, { scopes: [key, otherKey], query: 'Silent', limit: 2 }, context);
  await confirmWork(s, 101, 'work:skies', 'dec:search-1');
  assert.equal((await searchTitles(s.db, { scopes: [key, otherKey], query: 'Silent', cursor: first.next, limit: 2 }, context)).state, 'changed');
  // A renamed file no longer matches its old title until it is recognized again.
  await s.publish(library.map(([id, name]) => [id, id === 110 ? 'Renamed Thing - 06.mkv' : name]));
  const renamed = await searchTitles(s.db, { scopes: [key], query: 'silent harbor', limit: 10 }, context);
  assert.deepEqual(renamed.items.map(item => item.messageId), [103, 111]);
  assert.equal((await searchTitles(s.db, { scopes: Array(201).fill(0).map((_, i) => 'k' + i), query: 'x' }, context)).state, 'invalid_request');
});

// ---- Stage VI / VII: executable Sol contract, evaluation sets ------------------------------------------------------

import { readFile } from 'node:fs/promises';
import { validateBatchReport, validateRequest, validateReviewItem } from '../../../docs/contracts/foundation-iv-b-review.mjs';
import { evaluate, loadGold } from '../convergence/recognition/evaluate.mjs';

test('the Sol review contract accepts what the services produce and refuses client-supplied identity', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  for (const message of [101, 103, 105]) assert.ok(validateReviewItem(await reviewItem(s.db, key, message, s.context())), 'item ' + message);
  const item = await reviewItem(s.db, key, 103, s.context());
  const body = { scopeKey: key, messageId: 103, field: 'work', expected: item.fields.work.head.decision, annotationId: item.fields.work.head.annotation, decisionId: 'dec:sol-1' };
  assert.ok(validateRequest('confirm', body));
  assert.equal(validateRequest('confirm', { ...body, reviewer: 'mallory' }), false, 'identity never comes from the body');
  assert.equal(validateRequest('confirm', { ...body, owner: owner }), false);
  const items = [{ messageId: 103, field: 'work', expected: item.fields.work.head.decision, action: 'confirm', annotationId: item.fields.work.head.annotation },
    { messageId: 110, field: 'work', expected: 'dec:stale', action: 'confirm', annotationId: 'ann:x' }];
  assert.ok(validateRequest('batch', { scopeKey: key, batchKey: 'sol-batch', items }));
  assert.equal(validateRequest('batch', { scopeKey: key, batchKey: 'sol-batch', items: [{ ...items[0], decisionId: 'dec:forged' }] }), false);
  const report = await decideBatch(s.db, { scopeKey: key, batchKey: 'sol-batch', items }, s.context());
  assert.ok(validateBatchReport(report, items.length), JSON.stringify(report));
  assert.equal(report.outcome, 'partial');
});

test('gold-v1 frozen results are unchanged and challenge-v2 keeps the absolute requirements', async () => {
  const { catalog, splits } = await loadGold('v1');
  const frozen = JSON.parse(await readFile(join(import.meta.dirname, '..', 'convergence', 'recognition', 'gold', 'v1', 'frozen-results.json'), 'utf8'));
  const report = await evaluate(splits.frozen, catalog);
  assert.deepEqual(report.perField, frozen.perField, 'IV-B changed no rule: the frozen evaluation is reproduced exactly');
  assert.deepEqual(report.outcomes, frozen.outcomes);
  assert.deepEqual(report.work, frozen.work);
  const folder = join(import.meta.dirname, '..', 'convergence', 'recognition', 'gold', 'challenge-v2');
  const challengeCatalog = JSON.parse(await readFile(join(folder, 'catalog.json'), 'utf8'));
  const { items } = JSON.parse(await readFile(join(folder, 'items.json'), 'utf8'));
  const recorded = JSON.parse(await readFile(join(folder, 'results-rules-1.json'), 'utf8'));
  const challenge = await evaluate(items, challengeCatalog);
  assert.equal(challenge.digest, recorded.digest, 'deterministic replay of the recorded evaluation');
  assert.deepEqual(challenge.structural, { unauthorizedDisclosures: 0, fabricatedConfirmations: 0 });
  assert.equal(challenge.work.falseMerges, 0, 'no confirmed or provisional merge from similarity alone');
});

// ---- Stage V: reconciliation in computed mode ----------------------------------------------------------------------

import { orphanEntities } from '../convergence/resolution/registry.mjs';

test('FULL, DELTA, rename, removal, reappearance and alias change keep decisions and identities coherent (computed)', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const decision = await confirmWork(s, 101, 'work:skies', 'dec:g-1');
  await logicalDecision(s.db, { scopeKey: key, entityId: 'work:skies', op: 'promote', kind: 'work', basis: { messageId: 101, decision }, clientKey: 'lgd:g-1' }, s.context());
  // FULL: 101 unchanged, 102 renamed, 103 removed, 108 new.
  await s.publish([[101, library[0][1]], [102, 'Synthetic Skies S02E06 (31).mkv'], [104, library[3][1]], [108, 'Gousei no Sora S03E01.mkv']]);
  let fields = await s.materialized();
  assert.equal(fields.get(101).work.state, 'confirmed', 'same evidence: the decision carries over');
  assert.equal(fields.get(102), undefined, 'renamed: nothing shown until it is recognized again (physical result stays)');
  assert.equal((await s.recognize()).recognized, 2);
  fields = await s.materialized();
  assert.equal(fields.get(102).episode.value, 6);
  assert.equal(fields.get(108).work.value, 'work:skies');
  // Removal and reappearance: 103's earlier interpretation applies again without reprocessing.
  await s.publish([[101, library[0][1]], [102, 'Synthetic Skies S02E06 (31).mkv'], [103, library[2][1]], [104, library[3][1]], [108, 'Gousei no Sora S03E01.mkv']]);
  assert.equal((await s.recognize()).recognized, 0);
  assert.equal((await s.materialized()).get(103).work.state, 'ambiguous');
  // DELTA layer: the new item is recognized alone, earlier decisions stay eligible.
  const run = s.q('SELECT published_run FROM scope')[0].published_run;
  const [, runId, generation, head] = run.split('|');
  const deltaId = crypto.randomUUID();
  const delta = { format: 'rhea-inventory-delta-v1', kind: 'delta', scope: { ...scope }, base: { runId, generation: Number(generation), head },
    deltaId, prev: null, range: { after: 108, through: 109 }, count: 1, added: 1, pages: 1, page: 0, next: null, completedAt: 5,
    occurrences: [{ origin: 'primary', channelId: '41', topicId: 7, messageId: 109, kind: 'document', filename: 'Synthetic Skies S03E02.mkv', sizeBytes: 1109 }] };
  const importer = collectionImporter({ db: s.db, evidence: async () => null, deltaEvidence: async () => delta, access: async () => true, now: s.now });
  assert.equal((await importer.applyDelta({ operationId: 'op', deltaId, scope })).outcome, 'published');
  assert.equal((await s.recognize()).recognized, 1);
  fields = await s.materialized();
  assert.equal(fields.get(101).work.state, 'confirmed');
  assert.equal(fields.get(109).season.value, 3);
  // The only confirmed occurrence of work:skies disappears: the entity is reported orphaned, never deleted.
  assert.deepEqual(await orphanEntities(s.db, key, s.context()), []);
  await s.publish([[102, 'Synthetic Skies S02E06 (31).mkv'], [104, library[3][1]]]);
  assert.deepEqual((await orphanEntities(s.db, key, s.context())).map(item => [item.entity, item.status]), [['work:skies', 'orphaned']]);
  assert.equal((await entityView(s.db, 'work:skies', s.context())).state, 'active');
  // It comes back: no longer orphaned, the same decision applies.
  await s.publish([[101, library[0][1]], [102, 'Synthetic Skies S02E06 (31).mkv']]);
  assert.deepEqual(await orphanEntities(s.db, key, s.context()), []);
  assert.equal((await s.materialized()).get(101).work.state, 'confirmed');
});

test('IV-C rejects invalid host payloads and inconsistent complete reports', () => {
  const merge = {scopeKey:key,entityId:'work:first',target:'work:second',expectedVersion:1,op:'merge',clientKey:'lgd:merge'};
  assert.ok(validateRequest('entityDecision',merge));
  for (const invalid of [{...merge,owner:'other'},{...merge,target:null},{...merge,op:'constructor'}])
    assert.equal(validateRequest('entityDecision',invalid),false);
  const confirm = {messageId:1, action:'confirm', field:'episode', expected:null, annotationId:'ann:one'};
  for (const invalid of [{...confirm,principal:'other'},{...confirm,annotationId:null},{...confirm,source:'alternate'}])
    assert.equal(validateRequest('batch',{scopeKey:key,batchKey:'one',items:[invalid]}),false);
  assert.equal(validateBatchReport({total:1,outcome:'complete',applied:[],conflicts:[{index:0}],failed:[],notExecuted:[]},1),false);
});

test('a promotion requires the current physical observation even if the human head survives', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const decision = await confirmWork(s,101,'work:skies','dec:source');
  await s.publish([[101,'An entirely different work.mkv']]);
  assert.deepEqual(await logicalDecision(s.db,{scopeKey:key,entityId:'work:skies',op:'promote',kind:'work',
    basis:{messageId:101,decision},clientKey:'lgd:stale'},s.context()),{error:'evidence_changed'});
  assert.equal(s.count('logical_entity'),0);
});

test('rules-2 abstains on unmarked terminal numbers and technical-only trailers', async () => {
  const {parseName} = await import('../convergence/recognition/parse.mjs');
  for (const [name,field] of [['Gate 7.mkv','episode'],['x264-1080p-final.mkv','releaseGroup']]) {
    assert.ok(parseName(name).observations.some(item => item.field === field));
    assert.ok(!parseName(name,{version:'rules-2'}).observations.some(item => item.field === field));
  }
});

test('a split receipt recovers the plan after interruption and leaves associations untouched', async () => {
  const s=await setup();
  await s.publish(library);
  await s.recognize();
  const decision=await confirmWork(s,101,'work:skies','dec:split-basis');
  await logicalDecision(s.db,{scopeKey:key,entityId:'work:skies',op:'promote',kind:'work',basis:{messageId:101,decision},clientKey:'lgd:start'},s.context());
  const request={scopeKey:key,entityId:'work:skies',op:'split',expectedVersion:1,into:'work:new',occurrences:[{messageId:101}],clientKey:'lgd:plan'};
  const first=await logicalDecision(s.db,request,s.context());
  const retry=await logicalDecision(s.db,request,s.context());
  assert.equal(first.separation,'planned');
  assert.deepEqual(retry.plan,first.plan);
  assert.equal((await reviewItem(s.db,key,101,s.context())).fields.work.head.value,'work:skies');
});

test('a computed search continuation is bound to the authenticated reviewer', async () => {
  const s=await setup();
  await s.publish(library);
  await s.recognize();
  const query={scopes:[key],query:'silent',limit:1};
  const first=await searchTitles(s.db,query,s.context());
  assert.ok(first.next);
  assert.deepEqual(await searchTitles(s.db,{...query,cursor:first.next},s.context('another')), {state:'changed'});
});

test('a referenced alias source cannot contribute persisted ranking to a restricted review item', async () => {
  const s=await setup({mode:'persisted'});
  await s.publish(library);
  await s.recognize();
  const restricted=await reviewItem(s.db,key,101,s.context('reader',{sources:new Set()}));
  assert.deepEqual(restricted.fields,{});
  assert.equal(restricted.outcome,null);
  assert.deepEqual(restricted.suggestions,[]);
});
