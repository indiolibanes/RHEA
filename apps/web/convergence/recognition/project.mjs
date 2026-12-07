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
import { contractRecord, grantFor, sourceGrants, grantsCurrent, rejectionsFor } from './store.mjs';
import { aliasDigestOf, aliasIndexFor, catalogRevisions, gateOpen, interpretOccurrence } from './computed.mjs';
import { resolveEntity } from '../resolution/registry.mjs';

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
  // Foundation IV-B: processing control decides which recognizer view an occurrence has. 'computed' inputs derive
  // provisional/ambiguous fields now; any persisted recognizer head of such an occurrence is ignored (it is
  // withdrawn by the recognizer). Human heads always come from storage.
  const inputs = new Map((await db.prepare(`SELECT message_id, mode, evidence_digest, recognizer, rules, alias_digest, updated_at
    FROM recognition_input WHERE scope_key = ? AND message_id IN (SELECT value FROM json_each(?))`).bind(key, JSON.stringify(messages)).all())
    .results.map(row => [row.message_id, row]));
  const computedMessages = messages.filter(message => gateOpen(inputs.get(message), digests.get(message)));
  const humanFields = new Map();
  const referenced = new Set();
  for (const row of rows.results) {
    if (row.evidence_digest !== digests.get(row.message_id)) continue;
    if (computedMessages.includes(row.message_id) && JSON.parse(row.provenance).method !== 'human-review') continue;
    if (JSON.parse(row.provenance).method === 'human-review') {
      if (!humanFields.has(row.message_id)) humanFields.set(row.message_id, new Map());
      humanFields.get(row.message_id).set(row.field, row.value);
    }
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
    if (row.field === 'category' && provenance.rule === 'work_reference') referenced.add(row.message_id);
  }
  // A category taken from a reference work (not from the name) is that work's catalogue data: it is shown only when
  // the work itself is visible, i.e. its alias source is authorized (IV-B fix; IV-A showed it regardless).
  for (const message of referenced) if (!result.get(message)?.work) delete result.get(message).category;
  for (const [message, fields] of result) if (!Object.keys(fields).length) result.delete(message);
  if (computedMessages.length) await addComputed(db, { key, scope, state, items, digests, inputs, messages: computedMessages, sources, humanFields, result });
  return result;
}

// Computed provisional/ambiguous fields of gate-open occurrences, for fields without a human decision. The contract's
// eligibleField runs on the computed record with its deterministic recognizer decision as the (virtual) head, so
// the same generation, reconciliation and authorization conditions hold as for stored annotations.
async function addComputed(db, { key, scope, state, items, digests, inputs, messages, sources, humanFields, result }) {
  const { index } = await aliasIndexFor(db, sources);
  const rejections = await rejectionsFor(db, key, new Map(messages.map(message => [message, digests.get(message)])));
  const byMessage = new Map(items.map(item => [item.messageId, item]));
  for (const message of messages) {
    const item = byMessage.get(message);
    const occurrence = { origin: scope.origin, channelId: scope.channelId, topicId: scope.topicId, messageId: message, kind: item.kind,
      filename: item.filename, sizeBytes: item.sizeBytes, albumId: item.albumId };
    const computed = await interpretOccurrence({ scopeKey: key, run: state.published_run, seq: state.published_seq, occurrence, index,
      rejected: rejections.get(message) });
    const decided = humanFields.get(message) ?? new Map();
    for (const [field, { head }] of computed.fields) {
      if (decided.has(field)) {
        // A human decision stays; a differing current interpretation is only flagged for re-evaluation.
        if (result.get(message)?.[field] && JSON.stringify(head.assertion.value) !== decided.get(field)) result.get(message)[field].reevaluation = 'available';
        continue;
      }
      const { assertion } = head;
      const record = { schema: 1, id: head.id, scope: key, run: state.published_run, seq: state.published_seq, message, candidate: assertion.candidate,
        field, value: assertion.value, state: assertion.state, confidence: assertion.confidence, provenance: assertion.provenance,
        decision: { id: head.decisionId, at: inputs.get(message).updated_at, previous: null } };
      const context = { authorized: true, scope: key, run: state.published_run, seq: state.published_seq, message, historyRun: state.history_run,
        historySeq: state.history_seq, head: head.decisionId };
      if (!eligibleField(record, context)) continue;
      const alias = assertion.provenance.alias ? index.aliases.get(assertion.provenance.alias) : null;
      if (['work', 'alias', 'release'].includes(field) && (!alias || !sources.has(alias.sourceScope))) continue;
      if (field === 'category' && assertion.provenance.rule === 'work_reference' && !computed.fields.has('work')) continue;
      if (!result.has(message)) result.set(message, {});
      result.get(message)[field] = { value: assertion.value, state: assertion.state };
      if (field === 'work') result.get(message).alias = { value: alias.text, state: assertion.state };
    }
  }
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
    ...(Object.values(fields).some(field => field.reevaluation) && {
      reevaluation: Object.entries(fields).filter(([, field]) => field.reevaluation).map(([name]) => name).sort() }),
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
    // Annotation revision per scope plus the catalog revisions of the authorized alias sources: an alias change
    // alters computed interpretations, so it must end searches started before it (Foundation IV-B).
    revisions: async visible => {
      const catalog = await catalogRevisions(db, await sources());
      return [...await Promise.all(visible.map(source => annotationRevision(db, scopeKey(source.scope)))), catalog];
    },
    async forPage(source, items) {
      const allowed = await sources();
      const fields = await materializePage(db, { scope: source.scope, items, authorized: true, sources: allowed });
      const metas = new Map([...fields].map(([message, value]) => [message, displayMeta(value)]));
      // Foundation IV-B: a reviewer's merge regroups occurrences under the surviving work, following only merges
      // decided in scopes this reader is authorized for. One bounded query per page.
      const keys = [...new Set([...metas.values()].map(meta => meta?.workKey).filter(Boolean))];
      if (keys.length) {
        const merged = (await db.prepare(`SELECT entity_id FROM logical_head WHERE state = 'merged' AND entity_id IN (SELECT value FROM json_each(?))`)
          .bind(JSON.stringify(keys)).all()).results.map(row => row.entity_id);
        const scopes = new Set([scopeKey(source.scope), ...allowed]);
        const resolved = new Map();
        for (const key of merged) resolved.set(key, (await resolveEntity(db, key, scopes)).entity);
        for (const meta of metas.values()) if (meta?.workKey && resolved.has(meta.workKey)) meta.workKey = resolved.get(meta.workKey);
      }
      return metas;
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
  const pins = await sourceGrants(db,key,context);
  if (!pins) return {error:'denied'};
  const row = await db.prepare('SELECT * FROM annotation WHERE annotation_id = ? AND scope_key=?').bind(annotationId,key).first();
  if (!row) return await grantsCurrent(db,pins,context) ? null : {error:'denied'};
  const digest = await aliasDigestOf((await aliasIndexFor(db,context.sources ?? new Set([key]))).index);
  if (row.recognition_id && !await db.prepare('SELECT 1 FROM recognition_run WHERE recognition_id=? AND alias_digest=?').bind(row.recognition_id,digest).first()) return null;
  const provenance = JSON.parse(row.provenance);
  const candidates = row.recognition_id ? (await db.prepare(`SELECT rank, work_key, score, signals FROM recognition_candidate WHERE recognition_id = ?
    AND scope_key = ? AND message_id = ? AND evidence_digest = ? ORDER BY rank`).bind(row.recognition_id, row.scope_key, row.message_id, row.evidence_digest).all())
    .results.map(item => ({ rank: item.rank, work: item.work_key, score: item.score, signals: JSON.parse(item.signals) })) : [];
  if (!await grantsCurrent(db,pins,context)) return {error:'denied'};
  return { annotation: row.annotation_id, field: row.field, value: JSON.parse(row.value), state: row.state, confidence: row.confidence,
    method: provenance.method, version: provenance.version, rules: provenance.rules ?? null, normalizer: provenance.normalizer ?? null,
    ranking: provenance.ranking ?? null, evidence: provenance.evidence, span: provenance.source ?? null, rule: provenance.rule ?? null,
    numbering: provenance.numbering ?? null, ambiguity: provenance.ambiguity ?? null, candidates };
}
