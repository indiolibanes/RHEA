// Computed interpretations (Foundation IV-B): provisional and ambiguous assertions are a deterministic function of
// the evidence digest, the recognizer and rules versions and the authorized alias set, so they are computed when
// read instead of being persisted for every occurrence. Only decisions, rejections, review state and processing
// control are stored.
//
// Equivalence with IV-A: for the same evidence, versions and alias sources, the assertions, annotation ids and
// recognizer decision ids computed here are exactly those interpretationStatements() would have persisted (same
// interpret(), same annotationId(), same 'recognizer-1' decision digest). A human decision on a computed assertion
// materializes that recognizer annotation and its head inside the decision's own batch (see store.mjs decide()).
//
// Authorization: the alias index is built only from the caller's currently authorized source scopes. An alias from
// a source the caller cannot see is never indexed, so it cannot produce, rank, confirm or disambiguate a visible
// result. The cache key is the exact authorized source set with each source's catalog revision.
import { buildAliasIndex } from './aliases.mjs';
import { annotationId, digestOf, evidenceDigest, interpret, recognizerVersion } from './assertions.mjs';
import { generateCandidates } from './candidates.mjs';
import { defaultLimits } from './normalize.mjs';
import { parseName, rulesVersion } from './parse.mjs';
import { rankCandidates } from './rank.mjs';

// Reference works and aliases of the given source scopes (not retired), as buildAliasIndex expects them.
export async function loadCatalog(db, sources) {
  const keys = [...sources];
  if (!keys.length) return [];
  const list = JSON.stringify(keys);
  const works = await db.prepare('SELECT * FROM recognition_work WHERE retired_at IS NULL AND source_scope IN (SELECT value FROM json_each(?))').bind(list).all();
  const aliases = await db.prepare('SELECT * FROM recognition_alias WHERE retired_at IS NULL AND source_scope IN (SELECT value FROM json_each(?)) ORDER BY alias_id').bind(list).all();
  const byWork = new Map();
  for (const alias of aliases.results) {
    const key = alias.work_key + '\u0000' + alias.source_scope;
    if (!byWork.has(key)) byWork.set(key, []);
    byWork.get(key).push({ text: alias.text, kind: alias.kind });
  }
  return works.results.map(work => ({ workKey: work.work_key, sourceScope: work.source_scope, provenance: work.provenance,
    ...(work.category && { category: work.category }), ...(work.year !== null && { year: work.year }), ...(work.seasons !== null && { seasons: work.seasons }),
    titles: byWork.get(work.work_key + '\u0000' + work.source_scope) ?? [] })).filter(work => work.titles.length);
}

export const computedVersion = 'computed-1';
const cacheLimit = 8;
let databases = new WeakMap();
export const indexCacheStats = { hits: 0, misses: 0 };

export async function catalogRevisions(db, sources) {
  const keys = [...sources].sort();
  if (!keys.length) return [];
  const rows = await db.prepare(`SELECT source_scope, revision FROM recognition_catalog_revision
    WHERE source_scope IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(keys)).all();
  const found = new Map(rows.results.map(row => [row.source_scope, row.revision]));
  return keys.map(key => [key, found.get(key) ?? 0]);
}

// One statement per source scope, in the same batch as the catalog change.
export const catalogBump = (db, source) => db.prepare(`INSERT INTO recognition_catalog_revision (source_scope, revision) VALUES (?, 1)
  ON CONFLICT (source_scope) DO UPDATE SET revision = revision + 1`).bind(source);

// A fence that fails the batch when any of these sources' catalog changed since `revisions` was read.
export const catalogFence = (db, revisions) => db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE
  coalesce((SELECT group_concat(source_scope || '=' || revision, ',') FROM (SELECT source_scope, revision FROM recognition_catalog_revision
    WHERE source_scope IN (SELECT value FROM json_each(?)) ORDER BY source_scope)), '') <> ?`)
  .bind(JSON.stringify(revisions.map(([key]) => key)), revisions.filter(([, revision]) => revision > 0).map(([key, revision]) => key + '=' + revision).join(','));

export const catalogDigest = revisions => digestOf(['catalog-1', revisions], 24);

// The alias index for exactly these authorized sources, reused while no source's catalog revision changes.
export async function aliasIndexFor(db, sources) {
  if (!(sources instanceof Set)) throw new TypeError('authorized source scopes are required');
  const revisions = await catalogRevisions(db, sources);
  const key = JSON.stringify(revisions);
  let cache = databases.get(db);
  if (!cache) databases.set(db, cache = new Map());
  const cached = cache.get(key);
  if (cached) {
    indexCacheStats.hits++;
    cache.delete(key);
    cache.set(key, cached);
    return { index: cached, revisions };
  }
  indexCacheStats.misses++;
  const index = await buildAliasIndex(await loadCatalog(db, sources), { authorized: new Set(sources), rulesVersion });
  cache.set(key, index);
  while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
  return { index, revisions };
}
export const clearIndexCache = () => { databases = new WeakMap(); results.clear(); };

// The same alias digest recognizeScope records for a run.
export const aliasDigestOf = index => digestOf(['aliases-1', [...index.aliases.keys()].sort()], 24);

const recognizerDecision = id => digestOf(['recognizer-1', id], 32).then(digest => 'dec:' + digest);

// Bounded reuse of computed interpretations. The key holds everything the result depends on: the alias index
// instance (one per exact authorized source set and catalog revisions), scope, published run and sequence, the
// evidence digest inputs, the rejections on this and earlier evidence, and the limits. A new generation, catalog
// revision, rejection or source set is simply a different key; entries are never shared across source sets.
const resultLimit = 512;
const results = new Map();
const indexIds = new WeakMap();
let nextIndexId = 1;
export const resultCacheStats = { hits: 0, misses: 0 };
const rejectionKey = rejected => rejected ? JSON.stringify(['same', 'earlier'].map(kind => [...(rejected[kind] ?? new Map())]
  .map(([field, values]) => [field, [...values].sort()]).sort((a, b) => (a[0] < b[0] ? -1 : 1)))) : '';

// Interprets one occurrence exactly as recognizeScope does, without writing anything.
// `rejected` is { same: Map field -> Set, earlier: Map field -> Set } as rejectionsFor() returns it.
export async function interpretOccurrence(input) {
  const { scopeKey, run, seq, occurrence, index, rejected, limits = defaultLimits } = input;
  if (!indexIds.has(index)) indexIds.set(index, nextIndexId++);
  const key = JSON.stringify([indexIds.get(index), scopeKey, run, seq, occurrence.origin, occurrence.channelId, occurrence.topicId ?? null, occurrence.messageId,
    occurrence.kind ?? null, occurrence.filename ?? null, occurrence.sizeBytes ?? null, occurrence.albumId ?? null, rejectionKey(rejected),
    limits === defaultLimits ? 0 : JSON.stringify(limits)]);
  const cached = results.get(key);
  if (cached) { resultCacheStats.hits++; return cached; }
  resultCacheStats.misses++;
  const value = await computeOccurrence(input);
  results.set(key, value);
  if (results.size > resultLimit) results.delete(results.keys().next().value);
  return value;
}

async function computeOccurrence({ scopeKey, run, seq, occurrence, index, rejected, limits = defaultLimits }) {
  const parsed = parseName(occurrence.filename ?? '', { limits });
  const generated = parsed.ok ? generateCandidates(parsed, index) : { candidates: [] };
  const rejectedWorks = new Set([...(rejected?.same.get('work') ?? [])].map(value => JSON.parse(value)));
  const ranking = parsed.ok ? rankCandidates(generated, parsed, index, { rejected: rejectedWorks }) : { outcome: 'none', reason: 'invalid', ranked: [] };
  const result = await interpret({ scopeKey, run, seq, occurrence, parsed, ranking, index,
    rejected: rejected?.same ?? new Map(), rejectedEarlier: rejected?.earlier ?? new Map() });
  // Per field: every assertion with its deterministic ids; `head` is the best-ranked one (IV-A's head choice).
  const fields = new Map();
  for (const assertion of result.assertions) {
    const id = await annotationId(assertion, result.evidence);
    const decisionId = await recognizerDecision(id);
    if (!fields.has(assertion.field)) fields.set(assertion.field, { head: null, assertions: [] });
    const entry = { id, decisionId, assertion };
    fields.get(assertion.field).assertions.push(entry);
    if (!fields.get(assertion.field).head) fields.get(assertion.field).head = entry;
  }
  return { ...result, fields };
}

// The occurrence as stored in `occurrence` (0001), in the shape interpret() expects.
export const occurrenceOf = (scopeRow, row) => ({ origin: row.origin, channelId: row.channel_id, topicId: row.topic_id, messageId: row.message_id,
  kind: row.kind, filename: row.filename, sizeBytes: row.size_bytes, albumId: row.album_id });

// The annotation row a computed assertion corresponds to (annotation table columns).
export function annotationRow(entry, { evidence, recognitionId = null, at }) {
  const { assertion } = entry;
  return { annotation_id: entry.id, scope_key: assertion.scope, run_key: assertion.run, seq: assertion.seq, message_id: assertion.message,
    evidence_digest: evidence, candidate: assertion.candidate, field: assertion.field, value: JSON.stringify(assertion.value),
    state: assertion.state, confidence: assertion.confidence, method: assertion.provenance.method, method_version: assertion.provenance.version,
    provenance: JSON.stringify(assertion.provenance), recognition_id: recognitionId, created_at: at };
}

// Statements that persist a computed head the moment a human decides on it: the recognizer annotation, the
// recognizer decision and the recognizer head. They are idempotent (ON CONFLICT DO NOTHING) and are followed in the
// same batch by the decision's compare-and-swap, which fails unless the head is exactly this computed decision.
export function materializeStatements(db, { scopeKey, messageId, field, entries, headEntry, evidence, at }) {
  const statements = [];
  for (const entry of entries) {
    const row = annotationRow(entry, { evidence, at });
    statements.push(db.prepare(`INSERT INTO annotation (annotation_id, scope_key, run_key, seq, message_id, evidence_digest, candidate, field, value,
      state, confidence, method, method_version, provenance, recognition_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT (annotation_id) DO NOTHING`).bind(row.annotation_id, row.scope_key, row.run_key, row.seq, row.message_id, row.evidence_digest,
      row.candidate, row.field, row.value, row.state, row.confidence, row.method, row.method_version, row.provenance, at));
    statements.push(db.prepare(`INSERT INTO annotation_decision (decision_id, scope_key, message_id, field, annotation_id, kind, reviewer, reason, at,
      previous, evidence_digest) VALUES (?, ?, ?, ?, ?, 'recognizer', NULL, NULL, ?, NULL, ?) ON CONFLICT (decision_id) DO NOTHING`)
      .bind(entry.decisionId, scopeKey, messageId, field, entry.id, at, evidence));
  }
  statements.push(db.prepare(`INSERT INTO annotation_head (scope_key, message_id, field, decision_id, human, updated_at) VALUES (?, ?, ?, ?, 0, ?)
    ON CONFLICT (scope_key, message_id, field) DO NOTHING`).bind(scopeKey, messageId, field, headEntry.decisionId, at));
  return statements;
}

// Processing gate: a computed interpretation is visible (and decidable) only for an occurrence that the current
// recognizer processed in computed mode on this very evidence, with no pending alias staleness.
export const gateOpen = (input, evidence) => Boolean(input && input.mode === 'computed' && input.evidence_digest === evidence &&
  input.recognizer === recognizerVersion && input.rules === rulesVersion && input.alias_digest === 'current');

export const gateFence = (db, scopeKey, messageId, evidence) => db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (
  SELECT 1 FROM recognition_input WHERE scope_key = ? AND message_id = ? AND mode = 'computed' AND evidence_digest = ? AND recognizer = ?
  AND rules = ? AND alias_digest = 'current')`).bind(scopeKey, messageId, evidence, recognizerVersion, rulesVersion);

export { evidenceDigest };

// The computed head of one field of one occurrence, for a human decision: null unless the processing gate is open
// for the occurrence's current evidence. Returns the entries to materialize and the fences that bind the decision
// to this exact computation (gate and catalog revisions), to be placed before the decision's compare-and-swap.
export async function computedField(db, { scopeKey, row, field, sources, rejectionsFor, at }) {
  if (!(sources instanceof Set)) return null;
  const occurrence = occurrenceOf(null, row);
  const evidence = await evidenceDigest(occurrence);
  const input = await db.prepare('SELECT * FROM recognition_input WHERE scope_key = ? AND message_id = ?').bind(scopeKey, row.message_id).first();
  if (!gateOpen(input, evidence)) return null;
  const { index, revisions } = await aliasIndexFor(db, sources);
  const scope = await db.prepare('SELECT published_run, published_seq FROM scope WHERE scope_key = ?').bind(scopeKey).first();
  const rejected = (await rejectionsFor(db, scopeKey, new Map([[row.message_id, evidence]]))).get(row.message_id);
  const computed = await interpretOccurrence({ scopeKey, run: scope.published_run, seq: scope.published_seq, occurrence, index, rejected });
  const entry = computed.fields.get(field);
  if (!entry) return null;
  const alias = entry.head.assertion.provenance.alias;
  if (alias && !sources.has(index.aliases.get(alias)?.sourceScope)) return null;
  return { evidence, head: entry.head, entries: entry.assertions,
    fences: [gateFence(db, scopeKey, row.message_id, evidence), catalogFence(db, revisions)],
    materialize: materializeStatements(db, { scopeKey, messageId: row.message_id, field, entries: entry.assertions, headEntry: entry.head, evidence, at }) };
}
