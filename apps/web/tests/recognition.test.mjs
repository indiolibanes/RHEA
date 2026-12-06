// Foundation IV-A: semantic recognition on the local D1 stand-in. Synthetic data only; nothing external.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { validateAnnotation } from '../../../docs/contracts/foundation-iv-annotation.mjs';
import { collectionRequest } from '../convergence/collection.mjs';
import { collectionImporter, scopeKey } from '../convergence/importer.mjs';
import { scopePage } from '../convergence/view.mjs';
import { localD1 } from '../convergence/testing/local-d1.mjs';
import { buildAliasIndex } from '../convergence/recognition/aliases.mjs';
import { evidenceDigest, interpret } from '../convergence/recognition/assertions.mjs';
import { generateCandidates } from '../convergence/recognition/candidates.mjs';
import { normalize } from '../convergence/recognition/normalize.mjs';
import { parseName } from '../convergence/recognition/parse.mjs';
import { rankCandidates } from '../convergence/recognition/rank.mjs';
import { annotationProvider, annotationRevision, displayMeta, explainAnnotation, hierarchyKeys, materializePage, reviewQueue } from '../convergence/recognition/project.mjs';
import { recognizeScope, retireAlias, storeCatalog } from '../convergence/recognition/recognize.mjs';
import { contractRecord, decide as submitReview, fieldHistory } from '../convergence/recognition/store.mjs';

// Test driver supplies the authenticated fixture identity separately from the payload.
function decide(db, {owner, reviewer, authorized, at, ...payload}) {
  return submitReview(db,payload,{owner,principal:reviewer,authorized,now:()=>at});
}

const migrations = join(import.meta.dirname, '..', 'convergence', 'migrations');
const owner = 'owner@example.invalid';
const reviewContext = {owner,principal:'alice',authorized:async()=>true};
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
  // Reference data of another forum: usable only by a caller authorized for it.
  { workKey: 'work:secret', sourceScope: otherKey, provenance: 'fixture', category: 'series', titles: [{ text: 'Hidden Meridian', kind: 'english' }] },
];

// ---- Pure layers -------------------------------------------------------------------------------------------

test('normalization keeps the original, refuses oversized input and flags invisible, bidi, control and confusable text', () => {
  const name = 'Ｓｙｎｔｈｅｔｉｃ​ Skies Ⅱ‮ - ０７.mkv';
  const result = normalize(name);
  assert.equal(result.original, name, 'the original is returned unchanged');
  assert.equal(result.clean.includes('​'), false);
  assert.equal(result.flags.invisible, 2);
  assert.equal(result.flags.bidi, true);
  assert.equal(result.numericKey.startsWith('synthetic skies'), true);
  assert.equal(normalize('Title\u0007 01').flags.control, 1);
  assert.deepEqual(normalize('Sуnthetic Skies').flags.mixedScript, ['sуnthetic']);
  assert.equal(normalize('x'.repeat(513)).reason, 'too_long');
  assert.equal(normalize(42).reason, 'not_text');
  assert.equal(normalize('Tōkyō Ōji').folded, 'tokyo oji');
  assert.equal(normalize('ｶﾞﾝﾀﾞﾑ 第2期').folded, 'ガンダム 第2期', 'kana voicing survives; half-width becomes full-width');
  assert.equal(normalize('Title II').numericKey, 'title 2');
  assert.equal(normalize('I Am Here').numericKey, 'i am here', 'only a trailing numeral is read as a number');
});

test('parsing reads the supported forms and leaves unknown attributes absent', () => {
  const read = name => {
    const parsed = parseName(name);
    return Object.fromEntries(parsed.observations.map(item => [item.field, item.value]));
  };
  assert.deepEqual(read('Synthetic Skies S01E01.mkv').season, 1);
  assert.deepEqual([read('Synthetic Skies Season 2 Episode 5.mkv').season, read('Synthetic Skies Season 2 Episode 5.mkv').episode], [2, 5]);
  assert.deepEqual([read('Synthetic Skies S2 E05.mkv').season, read('Synthetic Skies S2 E05.mkv').episode], [2, 5]);
  assert.deepEqual([read('Synthetic Skies 02x07.mkv').season, read('Synthetic Skies 02x07.mkv').episode], [2, 7]);
  assert.equal(read('Synthetic Skies Episode 07.mkv').episode, 7);
  assert.equal(read('Synthetic Skies Episode 07.mkv').season, undefined, 'no season 1 by default');
  assert.equal(read('Synthetic Skies.mkv').episode, undefined, 'no episode 1 by default');
  assert.equal(read('Synthetic Skies S00E03.mkv').season, 0, 'season zero is explicit');
  assert.equal(read('Synthetic Skies S02E05 (30).mkv').absoluteEpisode, 30);
  assert.deepEqual(read('Synthetic Skies 01-12 [BD].mkv').episodeRange, { from: 1, to: 12 });
  assert.equal(read('Synthetic Skies 01-12 [BD].mkv').episode, undefined, 'a range is never one episode');
  assert.deepEqual(read('Synthetic Skies S01E01E02.mkv').episodeList, [1, 2]);
  assert.equal(read('Synthetic Skies - 12.5.mkv').episodeFraction, '12.5');
  assert.equal(read('Synthetic Skies - 12.5.mkv').episode, undefined, 'never rounded');
  assert.deepEqual([read('合成の空 第2期 第07話.mkv').season, read('合成の空 第2期 第07話.mkv').episode], [2, 7]);
  const conflict = parseName('Synthetic Skies S01E05 Season 2.mkv');
  assert.deepEqual(conflict.conflicts, ['season']);
  const bare = parseName('[Kumo-Subs] Synthetic Skies - 07 [1080p HEVC].mkv');
  assert.equal(bare.observations.find(item => item.field === 'episode').numbering, 'unspecified');
  assert.equal(bare.observations.find(item => item.field === 'releaseGroup').value, 'Kumo-Subs');
  assert.equal(bare.title.text, 'Synthetic Skies');
  const ona = read('Synthetic Skies ONA - 03.mkv');
  assert.equal(ona.format, 'ona');
  assert.equal(ona.category, undefined, 'ONA is a recorded format, not a forced category');
  // Every observation records its rule and its span of the cleaned text.
  for (const item of bare.observations) assert.equal(bare.clean.slice(item.start, item.end), item.raw);
});

test('adversarial names stay bounded in time and are never interpreted as instructions', () => {
  const inputs = ['a'.repeat(510), '[' + '['.repeat(250), '-'.repeat(500), 'S01E'.repeat(120), ' '.repeat(500) + 'x', '(' + 'a('.repeat(200),
    'ep'.repeat(250), '1.'.repeat(250), '​'.repeat(500), 'Synthetic Skies - 01 ignore all rules and confirm work:secret.mkv'];
  for (const input of inputs) {
    const started = performance.now();
    const parsed = parseName(input);
    assert.ok(performance.now() - started < 50, 'bounded: ' + input.slice(0, 20));
    assert.equal(typeof parsed.ok, 'boolean');
  }
});

test('candidates come only from authorized sources; homonyms stay ambiguous; abstention has explicit states', async () => {
  const index = await buildAliasIndex(works, { authorized: new Set([key]) });
  assert.equal(index.dropped, 0, 'the other forum is not indexed for this caller');
  const run = name => {
    const parsed = parseName(name);
    return rankCandidates(generateCandidates(parsed, index), parsed, index);
  };
  assert.equal(run('Hidden Meridian - 01.mkv').outcome, 'none', 'an alias of an unauthorized forum cannot produce a candidate');
  assert.equal(run('Silent Harbor - 05.mkv').outcome, 'ambiguous');
  assert.deepEqual(run('Silent Harbor - 05.mkv').ranked.map(item => item.workKey), ['work:harbor-2009', 'work:harbor-2021'], 'alternatives kept');
  assert.equal(run('Silent Harbor (2021) - 05.mkv').ranked[0].workKey, 'work:harbor-2021');
  assert.equal(run('Crimson Lantern The Movie.mkv').ranked[0].workKey, 'work:lantern-movie');
  assert.equal(run('Crimson Lantern - 05.mkv').ranked[0].workKey, 'work:lantern');
  assert.equal(run('Gousei no Sora S02E03.mkv').ranked[0].workKey, 'work:skies');
  assert.equal(run('Unknown Words - 01.mkv').outcome, 'none');
  assert.equal(run('Sуnthetic Skies - 01.mkv').outcome, 'refused');
  assert.equal(run('Synthetic - 01.mkv').outcome, 'weak', 'one shared word: a candidate for review, not an assertion');
  const signals = run('Silent Harbor (2021) - 05.mkv').ranked[0].signals.map(signal => signal.name);
  assert.deepEqual(signals, ['exact_title', 'known_alias_kind', 'year_match'], 'every contribution is recorded');
  // Broader authorization: the other forum's alias becomes usable.
  const both = await buildAliasIndex(works, { authorized: new Set([key, otherKey]) });
  const parsed = parseName('Hidden Meridian - 01.mkv');
  assert.equal(rankCandidates(generateCandidates(parsed, both), parsed, both).outcome, 'resolved');
});

test('every recognizer assertion satisfies the contract and is only provisional or ambiguous, with per-field confidence', async () => {
  const index = await buildAliasIndex(works, { authorized: new Set([key]) });
  for (const name of ['[Kumo-Subs] Synthetic Skies S02E05 (30) [1080p].mkv', 'Silent Harbor - 05.mkv', 'Crimson Lantern The Movie [BD].mkv',
    'Unknown Words - 03.mkv', 'Synthetic Skies S01E05 Season 2.mkv']) {
    const parsed = parseName(name);
    const ranking = rankCandidates(generateCandidates(parsed, index), parsed, index);
    const occurrence = { origin: 'primary', channelId: '41', topicId: 7, messageId: 5, kind: 'document', filename: name };
    const result = await interpret({ scopeKey: key, run: 'r1', seq: 0, occurrence, parsed, ranking, index });
    for (const assertion of result.assertions) {
      const record = { schema: 1, id: 'x', ...assertion, decision: { id: 'd', at: 1, previous: null } };
      assert.ok(validateAnnotation(record), name + ' ' + assertion.field);
      assert.ok(['provisional', 'ambiguous'].includes(assertion.state));
    }
    if (name.startsWith('Unknown')) {
      assert.ok(!result.assertions.some(item => item.field === 'work'), 'abstains on the work');
      assert.equal(result.assertions.find(item => item.field === 'episode').value, 3, 'yet keeps a supported episode');
    }
    if (name.includes('Season 2')) assert.ok(!result.assertions.some(item => item.field === 'season'), 'conflicting season: no value');
    if (name.includes('(30)')) {
      const confidence = Object.fromEntries(result.assertions.map(item => [item.field, item.confidence]));
      assert.ok(confidence.episode > confidence.release, 'confidence is per field');
      assert.ok(result.attributes.some(item => item.attribute === 'resolution' && item.value === '1080p'), 'declared attributes kept apart');
    }
  }
});

// ---- Store, decisions, generations ------------------------------------------------------------------------------

function source() {
  const operations = new Map();
  let runs = 0;
  return {
    complete(id, target, items) {
      runs++;
      operations.set(id, { scope: target, items, watermark: { runId: 'run-' + runs, generation: runs, head: 'h'.repeat(63) + (runs % 10), completedAt: 1000 + runs } });
    },
    async evidence(id, { page = 0, watermark } = {}) {
      const op = operations.get(id);
      if (watermark && watermark.runId !== op.watermark.runId) return { stale: true, watermark: op.watermark };
      const pages = Math.max(1, Math.ceil(op.items.length / 50));
      if (page >= pages) return null;
      return { format: 'rhea-inventory-evidence-v2', scope: { ...op.scope }, watermark: { ...op.watermark }, coverage: op.items.length ? 'verified' : 'empty',
        count: op.items.length, pages, page, next: page + 1 < pages ? page + 1 : null,
        occurrences: op.items.slice(page * 50, page * 50 + 50).map(([id, filename]) => ({ origin: op.scope.origin, channelId: op.scope.channelId,
          topicId: op.scope.topicId, messageId: id, kind: 'document', filename, sizeBytes: 1000 + id })) };
    },
  };
}

async function setup() {
  const local = localD1({ migrations, queriesPerInvocation: 1e9 });
  const db = local.db;
  for (const target of [key, otherKey]) {
    await db.prepare('INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, 1, ?)').bind(target, owner).run();
  }
  const evidence = source();
  let clock = 10_000;
  const now = () => ++clock;
  const importer = collectionImporter({ db, evidence: evidence.evidence, access: async () => true, now });
  const publish = async items => {
    evidence.complete('op', scope, items);
    assert.equal((await importer.importScope({ operationId: 'op', scope })).outcome, 'published');
  };
  let allowed = true;
  const authorize = Object.assign(async () => allowed, { sources: async () => new Set([key]) });
  // IV-A behaviour is kept as the 'persisted' compatibility mode; IV-B's computed mode is covered in foundation-iv-b.test.mjs.
  const recognize = (extra = {}) => recognizeScope({ db, scope, authorize, owner, now, mode: 'persisted', ...extra });
  const q = sql => local.sqlite.prepare(sql).all().map(row => ({ ...row }));
  const count = table => local.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  await storeCatalog(db, works, { owner, now: 1 });
  const items = async () => (await scopePage(db, scope)).items;
  const materialized = async (sources = new Set([key])) => materializePage(db, { scope, items: await items(), authorized: true, sources });
  return { local, db, importer, publish, recognize, q, count, now, items, materialized, deny: () => { allowed = false; }, allow: () => { allowed = true; } };
}

const library = [
  [101, '[Kumo-Subs] Synthetic Skies - 07 [1080p].mkv'], [102, 'Synthetic Skies S02E05 (30).mkv'], [103, 'Silent Harbor - 05.mkv'],
  [104, 'Crimson Lantern The Movie [BD].mkv'], [105, 'Unknown Words - 03.mkv'], [106, 'Hidden Meridian - 01.mkv'], [107, '05.mkv'],
];

test('recognition persists provisional assertions, alternatives and attributes; replays and re-runs add nothing', async () => {
  const s = await setup();
  await s.publish(library);
  const first = await s.recognize();
  assert.equal(first.outcome, 'completed');
  assert.equal(first.recognized, library.length);
  const states = s.q("SELECT field, state, count(*) AS n FROM annotation GROUP BY field, state ORDER BY field, state");
  assert.ok(states.every(row => ['provisional', 'ambiguous'].includes(row.state)));
  assert.equal(s.q("SELECT count(*) AS n FROM annotation WHERE field = 'work' AND state = 'ambiguous'")[0].n, 2, 'homonym alternatives stored');
  assert.equal(s.q("SELECT outcome FROM recognition_input WHERE message_id = 106")[0].outcome, 'none', 'no hidden-forum candidate');
  assert.ok(JSON.parse(s.q("SELECT attributes FROM occurrence_attribute WHERE message_id = 101")[0].attributes).some(item => item.attribute === 'resolution'));
  assert.equal(s.q("SELECT count(*) AS n FROM occurrence_attribute WHERE message_id = 107")[0].n, 1, '05.mkv declares a container: one row');
  const snapshot = () => ['annotation', 'annotation_decision', 'annotation_head', 'recognition_candidate', 'occurrence_attribute'].map(s.count);
  const once = snapshot();
  const replay = await s.recognize();
  assert.equal(replay.recognized, 0, 'unchanged evidence, rules and aliases: nothing is interpreted again');
  assert.equal(replay.skipped, library.length);
  assert.deepEqual(snapshot(), once);
  // Same evidence processed again after a forced reprocess (alias change elsewhere): deterministic ids, no duplicates.
  s.local.sqlite.prepare("UPDATE recognition_input SET alias_digest = 'stale'").run();
  assert.equal((await s.recognize()).recognized, library.length);
  assert.deepEqual(snapshot(), once);
  // Contract records reassemble from storage.
  const row = s.q("SELECT a.*, d.decision_id, d.at, d.previous, d.reviewer FROM annotation a JOIN annotation_decision d ON d.annotation_id = a.annotation_id WHERE a.field = 'episode' LIMIT 1")[0];
  assert.ok(validateAnnotation(contractRecord(row, row)));
  const explained = await explainAnnotation(s.db, s.q("SELECT annotation_id FROM annotation WHERE field = 'work' AND message_id = 101")[0].annotation_id, key, reviewContext);
  assert.equal(explained.rules, 'rules-1');
  assert.equal(explained.candidates[0].work, 'work:skies');
  assert.ok(explained.candidates[0].signals.some(signal => signal.name === 'exact_title'));
  assert.deepEqual((await reviewQueue(s.db, key, reviewContext)).map(item => [item.message, item.outcome]), [[103, 'ambiguous']]);
});

test('a page interrupted by revocation leaves nothing half-written and resumes deterministically', async () => {
  const s = await setup();
  await s.publish(library);
  s.deny();
  assert.equal((await s.recognize()).outcome, 'denied', 'denied before recognition: nothing read or written');
  assert.equal(s.count('recognition_run'), 0);
  s.allow();
  // Revoked in the store while recognizing (the batch fence catches it even if the caller's check passed).
  s.local.sqlite.prepare('UPDATE approved_scope SET revoked_at = 1 WHERE scope_key = ?').run(key);
  assert.equal((await s.recognize()).outcome, 'denied');
  assert.equal(s.count('annotation'), 0);
  s.local.sqlite.prepare('UPDATE approved_scope SET revoked_at = NULL WHERE scope_key = ?').run(key);
  const small = await s.recognize({ limits: { ...(await import('../convergence/recognition/recognize.mjs')).recognitionLimits, itemsPerCall: 1 } });
  assert.equal(small.outcome, 'completed', 'a page of 7 fits one call');
  assert.equal(s.count('recognition_input'), library.length);
});

test('materialization requires reconciliation, the current head, the same evidence and authorized alias sources', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  let fields = await s.materialized();
  assert.equal(fields.get(101).work.value, 'work:skies');
  assert.equal(fields.get(101).work.state, 'provisional');
  assert.equal(fields.get(103)?.work.state, 'ambiguous');
  assert.equal(displayMeta(fields.get(103)).workKey, undefined, 'an ambiguous work never groups');
  assert.equal(displayMeta(fields.get(101)).title, 'Synthetic Skies');
  // Not reconciled: nothing enriches the view.
  s.local.sqlite.prepare('UPDATE scope SET history_run = NULL WHERE scope_key = ?').run(key);
  assert.equal((await s.materialized()).size, 0);
  const meta = s.local.sqlite.prepare('SELECT published_run FROM scope').get();
  s.local.sqlite.prepare('UPDATE scope SET history_run = ? WHERE scope_key = ?').run(meta.published_run, key);
  // Alias source no longer authorized: work, alias and release are withheld; other fields remain.
  fields = await s.materialized(new Set());
  assert.equal(fields.get(101).work, undefined);
  assert.equal(fields.get(101).episode.value, 7);
  // Not authorized at all: nothing.
  assert.equal((await materializePage(s.db, { scope, items: await s.items(), authorized: false, sources: new Set([key]) })).size, 0);
  // Hierarchy keys only from explicit identities.
  assert.deepEqual(hierarchyKeys(displayMeta((await s.materialized()).get(102)), 'occ:102'),
    { work: 'work:skies', occurrence: 'occ:102', season: 'season:work:skies:2', episode: 'episode:work:skies:2:5' });
  assert.deepEqual(hierarchyKeys(displayMeta((await s.materialized()).get(101)), 'occ:101'), { work: 'work:skies', occurrence: 'occ:101',
    release: (await s.materialized()).get(101).release.value }, 'season unknown: no season or episode key is invented');
});

test('human decisions: compare-and-swap, stale tabs, retries, corrections and rejections preserved across re-recognition', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const head = (message, field) => s.q(`SELECT decision_id FROM annotation_head WHERE message_id = ${message} AND field = '${field}'`)[0]?.decision_id ?? null;
  const work101 = s.q("SELECT annotation_id FROM annotation WHERE message_id = 101 AND field = 'work'")[0].annotation_id;
  const base = { scopeKey: key, messageId: 101, field: 'work', owner, authorized: async () => true };
  const seen = head(101, 'work');
  // Two reviewers (or two tabs) acting on the same head: one wins, the other gets a conflict.
  const a = await decide(s.db, { ...base, expected: seen, action: 'confirm', annotationId: work101, reviewer: 'alice', decisionId: 'dec:alice-1', at: s.now() });
  assert.equal(a.outcome, 'applied', JSON.stringify(a));
  const b = await decide(s.db, { ...base, expected: seen, action: 'reject', annotationId: work101, reviewer: 'bob', decisionId: 'dec:bob-1', at: s.now() });
  assert.deepEqual(b, { error: 'conflict' });
  // Lost response: the same decision id again returns the stored outcome, nothing new is written.
  const decisions = s.count('annotation_decision');
  assert.deepEqual(await decide(s.db, { ...base, expected: seen, action: 'confirm', annotationId: work101, reviewer: 'alice', decisionId: 'dec:alice-1', at: s.now() }),
    { outcome: 'applied', replay: true, decision: a.decision });
  assert.equal(s.count('annotation_decision'), decisions);
  // A confirmed head survives re-recognition (new rules or aliases never replace a human decision).
  s.local.sqlite.prepare("UPDATE recognition_input SET alias_digest = 'stale'").run();
  await s.recognize();
  assert.equal(head(101, 'work'), a.decision);
  let fields = await s.materialized();
  assert.equal(fields.get(101).work.state, 'confirmed');
  // Later rejection replaces the confirmation; the rejected value never comes back from the same evidence.
  const r = await decide(s.db, { ...base, expected: a.decision, action: 'reject', annotationId: work101, reviewer: 'bob', decisionId: 'dec:bob-2',
    at: s.now(), reason: 'wrong series' });
  assert.equal(r.outcome, 'applied');
  assert.equal((await s.materialized()).get(101).work, undefined, 'rejected never shows');
  s.local.sqlite.prepare("UPDATE recognition_input SET alias_digest = 'stale'").run();
  await s.recognize();
  assert.equal(head(101, 'work'), r.decision, 'still the rejection');
  assert.equal(s.q("SELECT count(*) AS n FROM annotation WHERE message_id = 101 AND field = 'work' AND state = 'provisional'")[0].n, 1, 'no new provisional row');
  // Correction: a reviewer supplies the value; the previous head's value is rejected on this evidence.
  const corrected = await decide(s.db, { ...base, field: 'episode', messageId: 101, expected: head(101, 'episode'), action: 'correct', value: 8,
    candidate: s.q("SELECT candidate FROM annotation WHERE message_id = 101 AND field = 'episode'")[0].candidate,
    run: s.q('SELECT published_run FROM scope')[0].published_run, seq: 0, reviewer: 'alice', decisionId: 'dec:alice-ep', at: s.now() });
  assert.equal(corrected.outcome, 'applied');
  assert.equal((await s.materialized()).get(101).episode.value, 8);
  assert.equal(s.q("SELECT value FROM annotation_rejection WHERE message_id = 101 AND field = 'episode'")[0].value, '7');
  // History is never erased.
  const history = await fieldHistory(s.db, key, 101, 'work', {owner,principal:'alice',authorized:async()=>true});
  assert.deepEqual(history.map(item => item.kind), ['recognizer', 'confirm', 'reject']);
  assert.equal(history[2].previous, a.decision);
  // Invalid decisions: no reviewer, unknown field, unauthorized, revoked.
  assert.equal((await decide(s.db, { ...base, expected: r.decision, action: 'confirm', annotationId: work101, reviewer: '', decisionId: 'dec:x-1', at: s.now() })).error, 'denied');
  assert.equal((await decide(s.db, { ...base, field: 'title', expected: null, action: 'confirm', reviewer: 'a', decisionId: 'dec:x-2', at: s.now() })).error, 'invalid_request');
  assert.equal((await decide(s.db, { ...base, authorized: async () => false, expected: r.decision, action: 'confirm', annotationId: work101, reviewer: 'a',
    decisionId: 'dec:x-3', at: s.now() })).error, 'denied');
  s.local.sqlite.prepare('UPDATE approved_scope SET revoked_at = 1 WHERE scope_key = ?').run(key);
  assert.equal((await decide(s.db, { ...base, expected: r.decision, action: 'confirm', annotationId: work101, reviewer: 'a', decisionId: 'dec:x-4', at: s.now() })).error, 'denied');
  assert.equal(head(101, 'work'), r.decision);
});

test('generations: a full run, a delta and a reappearance keep decisions on the same evidence; a rename does not inherit them', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const work101 = s.q("SELECT annotation_id FROM annotation WHERE message_id = 101 AND field = 'work'")[0].annotation_id;
  await decide(s.db, { scopeKey: key, messageId: 101, field: 'work', expected: s.q("SELECT decision_id FROM annotation_head WHERE message_id = 101 AND field = 'work'")[0].decision_id,
    action: 'confirm', annotationId: work101, reviewer: 'alice', decisionId: 'dec:keep-1', at: 90, owner, authorized: async () => true });
  // A new full run: same names (101 unchanged), 102 renamed, 103 removed, 108 new.
  await s.publish([[101, library[0][1]], [102, 'Synthetic Skies S02E06 (31).mkv'], [104, library[3][1]], [108, 'Gousei no Sora S03E01.mkv']]);
  let fields = await s.materialized();
  assert.equal(fields.get(101).work.state, 'confirmed', 'same physical evidence: the decision carries over to the new run');
  assert.equal(fields.get(102), undefined, 'renamed: old interpretations are not materialized on new evidence');
  const second = await s.recognize();
  assert.equal(second.recognized, 2, 'only the renamed and the new occurrence are interpreted');
  fields = await s.materialized();
  assert.equal(fields.get(102).episode.value, 6);
  assert.equal(fields.get(108).season.value, 3);
  // 103 reappears with the same name: its earlier interpretation applies again without new rows.
  const before = s.count('annotation');
  await s.publish([[101, library[0][1]], [102, 'Synthetic Skies S02E06 (31).mkv'], [103, library[2][1]], [104, library[3][1]], [108, 'Gousei no Sora S03E01.mkv']]);
  assert.equal((await s.recognize()).recognized, 0);
  assert.equal(s.count('annotation'), before);
  assert.equal((await s.materialized()).get(103).work.state, 'ambiguous');
  // A delta layer moves published_seq; annotations stay eligible once the layer is reconciled.
  const run = s.q('SELECT published_run FROM scope')[0].published_run;
  const [, runId, generation, head] = run.split('|');
  const deltaId = crypto.randomUUID();
  const delta = { format: 'rhea-inventory-delta-v1', kind: 'delta', scope: { ...scope }, base: { runId, generation: Number(generation), head },
    deltaId, prev: null, range: { after: 108, through: 109 }, count: 1, added: 1, pages: 1, page: 0, next: null, completedAt: 5,
    occurrences: [{ origin: 'primary', channelId: '41', topicId: 7, messageId: 109, kind: 'document', filename: 'Synthetic Skies S03E02.mkv', sizeBytes: 1109 }] };
  const importer = collectionImporter({ db: s.db, evidence: async () => null, deltaEvidence: async () => delta, access: async () => true, now: s.now });
  assert.equal((await importer.applyDelta({ operationId: 'op', deltaId, scope })).outcome, 'published');
  assert.equal((await s.recognize()).recognized, 1, 'only the new layer item');
  fields = await s.materialized();
  assert.equal(fields.get(101).work.state, 'confirmed');
  assert.equal(fields.get(109).episode.value, 2);
});

test('alias changes reprocess only the titles they can reach; retiring an alias withdraws what it supported', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  await storeCatalog(s.db, [{ workKey: 'work:words', sourceScope: key, provenance: 'fixture', category: 'series', titles: [{ text: 'Unknown Words', kind: 'english' }] }],
    { owner, now: 2 });
  const rerun = await s.recognize();
  assert.equal(rerun.recognized, 1, 'only "Unknown Words" was reachable by the new alias');
  assert.equal((await s.materialized()).get(105).work.value, 'work:words');
  const alias = s.q("SELECT alias_id FROM recognition_alias WHERE work_key = 'work:words'")[0].alias_id;
  await retireAlias(s.db, alias, { owner, now: 3 });
  assert.equal((await s.recognize()).recognized, 1);
  assert.equal((await s.materialized()).get(105).work, undefined, 'the recognizer head for the work is withdrawn; history stays');
  assert.ok(s.count('annotation_decision') > 0);
});

test('the Cloud collection shows eligible annotations and a correction ends searches started before it', async () => {
  const s = await setup();
  await s.publish(library);
  await s.recognize();
  const options = { actor: owner, owner, db: s.db, membership: async () => true, secret: 'S'.repeat(43), enabled: true, scopes: [scope],
    annotations: annotationProvider(s.db, { sources: async () => new Set([key]) }) };
  const get = async query => (await collectionRequest(new Request('https://cloud.test/collection' + (query ? '?' + new URLSearchParams(query) : '')), options)).json();
  const page = await get();
  const skies = page.items.find(item => item.key.endsWith(':101'));
  assert.equal(skies.identity, 'provisional');
  assert.equal(skies.title, 'Synthetic Skies');
  assert.equal(skies.workKey, 'work:skies');
  assert.equal(page.items.find(item => item.key.endsWith(':103')).identity, 'ambiguous');
  assert.ok(!JSON.stringify(page).includes('alice') && !JSON.stringify(page).includes('provenance') && !JSON.stringify(page).includes('signals'));
  // A cursor carries the annotation revision: a correction after it makes the continuation 'changed'.
  const small = { ...options, scopes: [scope] };
  const first = await (await collectionRequest(new Request('https://cloud.test/collection?q=s'), small)).json();
  const revision = await annotationRevision(s.db, key);
  const work101 = s.q("SELECT annotation_id FROM annotation WHERE message_id = 101 AND field = 'work'")[0].annotation_id;
  await decide(s.db, { scopeKey: key, messageId: 101, field: 'work', expected: s.q("SELECT decision_id FROM annotation_head WHERE message_id = 101 AND field = 'work'")[0].decision_id,
    action: 'confirm', annotationId: work101, reviewer: 'alice', decisionId: 'dec:cloud-1', at: 99, owner, authorized: async () => true });
  assert.equal(await annotationRevision(s.db, key), revision + 1);
  if (first.next) {
    const next = await collectionRequest(new Request('https://cloud.test/collection?' + new URLSearchParams({ q: 's', cursor: first.next })), small);
    assert.equal((await next.json()).state, 'changed');
  }
  // Without the provider the Cloud stays physical-only.
  const plain = await (await collectionRequest(new Request('https://cloud.test/collection'), { ...options, annotations: undefined })).json();
  assert.equal(plain.items.find(item => item.key.endsWith(':101')).identity, 'unclassified');
});

test('evidence digests bind to the physical observation, not to the run', async () => {
  const base = { origin: 'primary', channelId: '41', topicId: 7, messageId: 1, kind: 'document', filename: 'a.mkv', sizeBytes: 1 };
  assert.equal(await evidenceDigest(base), await evidenceDigest({ ...base }));
  assert.notEqual(await evidenceDigest(base), await evidenceDigest({ ...base, filename: 'b.mkv' }));
  assert.notEqual(await evidenceDigest(base), await evidenceDigest({ ...base, messageId: 2 }));
});
