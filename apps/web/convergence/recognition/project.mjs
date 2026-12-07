// Authorized projection of annotations (Foundation IV-A), for the III-G Cloud collection.
//
// An annotation is shown only if the contract's reference predicate `eligibleField` accepts it against the
// published generation: current authorization, same scope and message, the published run and sequence fully
// reconciled (history_run/history_seq), and the field head still pointing at its decision; rejected never shows.
//
// Generation binding by evidence (a compatible extension of the contract, documented in
// foundation-iv-annotation-contract.md): annotations are immutable and keep the (run, seq) at which they were made.
// A new delta layer or full run does not invalidate them by itself: an annotation is re-bound to the current
// (run, seq) only when the occurrence's evidence digest in the *current* view equals the digest it was made on
// (same physical message, same name, size and album). A renamed or changed file has a different digest: its old
// annotations and decisions stay in history but are never materialized on the new evidence.
//
// The display title is the text of the alias the work assertion rests on (its provenance), never a work's
// catalogue title, and only from a currently authorized, non-retired alias source.
// Only a whitelist leaves this module: no raw evidence, provenance, reviewer, candidates or rejected edges. Display
// titles come from aliases whose source scope is currently authorized; a work's catalogue title is never used.
import { eligibleField } from '../../../../docs/contracts/foundation-iv-annotation.mjs';
import { scopeKey } from '../importer.mjs';
import { evidenceDigest } from './assertions.mjs';
import { contractRecord, grantFor } from './store.mjs';

export async function annotationRevision(db, key) {
  return (await db.prepare('SELECT revision FROM annotation_revision WHERE scope_key = ?').bind(key).first('revision')) ?? 0;
}

// Eligible fields for the items of one page of the published view. `authorized` must be the caller's current
// proof (true) for this scope; `sources` the alias source scopes it is currently authorized for.
export async function materializePage(db, { scope, items, authorized, sources }) {
  const key = scopeKey(scope);
  const result = new Map();
  if (authorized !== true || !items.length || !(sources instanceof Set)) return result;
  const state = await db.prepare('SELECT published_run, published_seq, history_run, history_seq FROM scope WHERE scope_key = ?').bind(key).first();
  if (!state?.published_run) return result;
  const messages = items.map(item => item.messageId).filter(Number.isSafeInteger);
  if (!messages.length) return result;
  const rows = await db.prepare(`SELECT h.field AS head_field, h.decision_id AS head, d.decision_id, d.at, d.previous, d.reviewer, a.*
    FROM annotation_head h JOIN annotation_decision d ON d.decision_id = h.decision_id JOIN annotation a ON a.annotation_id = d.annotation_id
    WHERE h.scope_key = ? AND h.message_id IN (SELECT value FROM json_each(?))`).bind(key, JSON.stringify(messages)).all();
  const aliasIds = [...new Set(rows.results.map(row => JSON.parse(row.provenance).alias).filter(Boolean))];
  const aliasRows = aliasIds.length ? new Map((await db.prepare(`SELECT alias_id, source_scope, text, retired_at FROM recognition_alias WHERE alias_id IN
    (SELECT value FROM json_each(?))`).bind(JSON.stringify(aliasIds)).all()).results.map(row => [row.alias_id, row])) : new Map();
  const aliasSources = new Map([...aliasRows].map(([id, row]) => [id, row.source_scope]));
  const digests = new Map();
  for (const item of items) {
    digests.set(item.messageId, await evidenceDigest({ origin: scope.origin, channelId: scope.channelId, topicId: scope.topicId, messageId: item.messageId,
      kind: item.kind, filename: item.filename, sizeBytes: item.sizeBytes, albumId: item.albumId }));
  }
  for (const row of rows.results) {
    if (row.evidence_digest !== digests.get(row.message_id)) continue;
    const provenance = JSON.parse(row.provenance);
    // Work, alias and release rest on an alias: its source must be authorized now, or the field is withheld.
    if (['work', 'alias', 'release'].includes(row.field) && provenance.alias && !sources.has(aliasSources.get(provenance.alias))) continue;
    if (['work', 'alias', 'release'].includes(row.field) && provenance.method !== 'human-review' && !provenance.alias) continue;
    const record = { ...contractRecord(row, row), run: state.published_run, seq: state.published_seq };
    const context = { authorized: true, scope: key, run: state.published_run, seq: state.published_seq, message: row.message_id,
      historyRun: state.history_run, historySeq: state.history_seq, head: row.head };
    if (!eligibleField(record, context)) continue;
    if (!result.has(row.message_id)) result.set(row.message_id, {});
    result.get(row.message_id)[row.field] = { value: record.value, state: record.state };
    // The display title: the text of the alias an eligible work rests on (authorized source, not retired).
    const alias = row.field === 'work' && provenance.alias ? aliasRows.get(provenance.alias) : null;
    if (alias && alias.retired_at === null) result.get(row.message_id).alias = { value: alias.text, state: record.state };
  }
  return result;
}

// The display metadata III-G's `occurrence()` accepts, from eligible fields only. An ambiguous work is labelled
// but never used as a grouping key (that would merge works the evidence does not distinguish).
export function displayMeta(fields) {
  if (!fields) return null;
  const work = fields.work;
  const grouped = work && work.state !== 'ambiguous';
  const integer = name => Number.isSafeInteger(fields[name]?.value) ? fields[name].value : undefined;
  return {
    identity: work ? work.state : 'unclassified',
    ...(grouped && { workKey: work.value }),
    ...(grouped && typeof fields.alias?.value === 'string' && { title: fields.alias.value }),
    ...(fields.category && { category: fields.category.value }),
    ...(integer('season') !== undefined && { season: integer('season') }),
    ...(integer('episode') !== undefined && { episode: integer('episode') }),
    ...(integer('absoluteEpisode') !== undefined && { absoluteEpisode: integer('absoluteEpisode') }),
    ...(fields.edition && { edition: fields.edition.value }),
    ...(grouped && fields.release && { releaseKey: fields.release.value }),
    states: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.state])),
  };
}

// Stable hierarchy keys, only from explicit identities (never from title text):
//   series:  work -> season -> episode -> release -> occurrence
//   movie / ova / special: work -> edition -> release -> occurrence
// A level whose identity is unknown has no key; nothing is guessed (no season 1, no episode 1).
export function hierarchyKeys(meta, occurrenceKey) {
  if (!meta?.workKey) return { occurrence: occurrenceKey };
  const keys = { work: meta.workKey, occurrence: occurrenceKey };
  const episodic = !meta.category || meta.category === 'series';
  if (episodic && meta.season !== undefined) {
    keys.season = `season:${meta.workKey}:${meta.season}`;
    if (meta.episode !== undefined) keys.episode = `episode:${meta.workKey}:${meta.season}:${meta.episode}`;
  } else if (episodic && meta.absoluteEpisode !== undefined) keys.episode = `episode:${meta.workKey}:absolute:${meta.absoluteEpisode}`;
  if (!episodic && meta.edition) keys.edition = `edition:${meta.workKey}:${meta.edition}`;
  if (meta.releaseKey) keys.release = meta.releaseKey;
  return keys;
}

// Adapter for collectionRequest (III-G): annotation revisions join the cursor fingerprint, and each page's eligible
// metadata is loaded before its items are shaped. Off unless the host passes it.
export function annotationProvider(db, { sources }) {
  return {
    revisions: visible => Promise.all(visible.map(source => annotationRevision(db, scopeKey(source.scope)))),
    async forPage(source, items) {
      const fields = await materializePage(db, { scope: source.scope, items, authorized: true, sources: await sources() });
      return new Map([...fields].map(([message, value]) => [message, displayMeta(value)]));
    },
  };
}

// ---- Internal review contracts (no route, no MCP tool) ----------------------------------------------------------
//
// Shapes the future review service (Sol) and an authorized MCP read (IV-B) can expose. They read the review store,
// so they include candidates and explanations; callers must prove owner authorization for the scope first.

// Occurrences that need a human: ambiguous, weak, refused or conflicting recognitions, oldest first.
export async function reviewQueue(db, key, context, { limit = 50, after = 0 } = {}) {
  const grant = await grantFor(db,key,context);
  if (!grant) return {error:'denied'};
  const rows = await db.prepare(`SELECT message_id, outcome, reason, updated_at FROM recognition_input WHERE scope_key = ? AND message_id > ?
    AND outcome IN ('ambiguous', 'weak', 'refused', 'invalid') ORDER BY message_id LIMIT ?`).bind(key, after, Math.min(200, limit)).all();
  if (await grantFor(db,key,context) !== grant) return {error:'denied'};
  return rows.results.map(row => ({ message: row.message_id, outcome: row.outcome, reason: row.reason, updatedAt: row.updated_at }));
}

// Why the recognizer produced an interpretation: method and versions, the rule and span it read, the candidate and
// its signals. Reproducible: the same evidence, rules and aliases give the same explanation.
export async function explainAnnotation(db, annotationId, key, context) {
  const grant = await grantFor(db,key,context);
  if (!grant) return {error:'denied'};
  const row = await db.prepare('SELECT * FROM annotation WHERE annotation_id = ? AND scope_key=?').bind(annotationId,key).first();
  if (!row) return await grantFor(db,key,context) === grant ? null : {error:'denied'};
  const provenance = JSON.parse(row.provenance);
  const candidates = row.recognition_id ? (await db.prepare(`SELECT rank, work_key, score, signals FROM recognition_candidate WHERE recognition_id = ?
    AND scope_key = ? AND message_id = ? AND evidence_digest = ? ORDER BY rank`).bind(row.recognition_id, row.scope_key, row.message_id, row.evidence_digest).all())
    .results.map(item => ({ rank: item.rank, work: item.work_key, score: item.score, signals: JSON.parse(item.signals) })) : [];
  if (await grantFor(db,key,context) !== grant) return {error:'denied'};
  return { annotation: row.annotation_id, field: row.field, value: JSON.parse(row.value), state: row.state, confidence: row.confidence,
    method: provenance.method, version: provenance.version, rules: provenance.rules ?? null, normalizer: provenance.normalizer ?? null,
    ranking: provenance.ranking ?? null, evidence: provenance.evidence, span: provenance.source ?? null, rule: provenance.rule ?? null,
    numbering: provenance.numbering ?? null, ambiguity: provenance.ambiguity ?? null, candidates };
}
