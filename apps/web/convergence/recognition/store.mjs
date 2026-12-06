// Persistence of recognition results and human decisions (Foundation IV-A), on the Convergence D1 schema
// (migration 0006). Every write is fenced by the scope's current approval; human decisions additionally by a
// compare-and-swap on the field head they replace. Rows are immutable except the head pointer, the per-scope
// revision and the incremental bookkeeping (recognition_input, recognition_run).
import { validateAnnotation } from '../../../../docs/contracts/foundation-iv-annotation.mjs';
import { annotationId, contractSchema, digestOf, evidenceDigest, recognizerMethod } from './assertions.mjs';

export const reviewMethod = 'human-review';
export const reviewVersion = 'review-1';
export const decisionFields = ['work', 'alias', 'category', 'season', 'episode', 'absoluteEpisode', 'edition', 'release'];
const maxParams = 99;

// Multi-row INSERT statements bounded by D1's parameter limit.
export function insertMany(db, table, columns, rows, tail = '') {
  const per = Math.max(1, Math.floor(maxParams / columns.length));
  const statements = [];
  for (let index = 0; index < rows.length; index += per) {
    const chunk = rows.slice(index, index + per);
    statements.push(db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ` +
      chunk.map(() => '(' + columns.map(() => '?').join(', ') + ')').join(', ') + (tail ? ' ' + tail : '')).bind(...chunk.flat()));
  }
  return statements;
}

// The approval fence: the whole batch fails (CHECK lease_lost) if the scope is not approved or was revoked.
export const approvalFence = (db, scopeKey, owner) => db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS
  (SELECT 1 FROM approved_scope WHERE scope_key = ? AND revoked_at IS NULL AND (? IS NULL OR approved_by = ?))`).bind(scopeKey, owner ?? null, owner ?? null);

const revisionBump = (db, scopeKey, at) => db.prepare(`INSERT INTO annotation_revision (scope_key, revision, updated_at) VALUES (?, 1, ?)
  ON CONFLICT (scope_key) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`).bind(scopeKey, at);

// Daily D1 budget shared with ingestion (budget_day): recognition reserves its writes before it makes them.
export async function reserveWrites(db, rows, { now = Date.now(), dailyRows = 5000, reserve = 2000 } = {}) {
  const day = new Date(now).toISOString().slice(0, 10);
  await db.prepare('INSERT INTO budget_day (day, limit_rows, updated_at) VALUES (?, ?, ?) ON CONFLICT (day) DO NOTHING').bind(day, dailyRows, now).run();
  const result = await db.prepare(`UPDATE budget_day SET estimated = estimated + ?, updated_at = ? WHERE day = ? AND exhausted_at IS NULL
    AND max(estimated, reported) + ? <= min(limit_rows, ?) - ?`).bind(rows, now, day, rows, dailyRows, reserve).run();
  return result.meta.changes === 1;
}

export async function inputsFor(db, scopeKey, messages) {
  if (!messages.length) return new Map();
  const rows = await db.prepare(`SELECT * FROM recognition_input WHERE scope_key = ? AND message_id IN (SELECT value FROM json_each(?))`)
    .bind(scopeKey, JSON.stringify(messages)).all();
  return new Map(rows.results.map(row => [row.message_id, row]));
}

// Rejections of these occurrences: on the same evidence (never regenerated) or on older evidence (reconsidered only
// as an ambiguous alternative for review).
export async function rejectionsFor(db, scopeKey, digests) {
  const messages = [...digests.keys()];
  const result = new Map(messages.map(message => [message, { same: new Map(), earlier: new Map() }]));
  if (!messages.length) return result;
  const rows = await db.prepare(`SELECT message_id, field, value, evidence_digest FROM annotation_rejection WHERE scope_key = ?
    AND message_id IN (SELECT value FROM json_each(?))`).bind(scopeKey, JSON.stringify(messages)).all();
  for (const row of rows.results) {
    const bucket = row.evidence_digest === digests.get(row.message_id) ? result.get(row.message_id).same : result.get(row.message_id).earlier;
    if (!bucket.has(row.field)) bucket.set(row.field, new Set());
    bucket.get(row.field).add(row.value);
  }
  return result;
}

// Statements persisting one occurrence's interpretation. The recognizer's head moves only over a recognizer head
// (human = 0); a human decision is never replaced by a recognition. Fields the recognizer no longer asserts lose
// their recognizer head (the history stays in annotation/annotation_decision).
export async function interpretationStatements(db, { scopeKey, recognitionId, occurrence, result, heads, at, rules, recognizer }) {
  const annotations = [];
  const decisions = [];
  const headRows = [];
  const firstPerField = new Map();
  for (const assertion of result.assertions) {
    const id = await annotationId(assertion, result.evidence);
    annotations.push([id, assertion.scope, assertion.run, assertion.seq, assertion.message, result.evidence, assertion.candidate, assertion.field,
      JSON.stringify(assertion.value), assertion.state, assertion.confidence, assertion.provenance.method, assertion.provenance.version,
      JSON.stringify(assertion.provenance), recognitionId, at]);
    const decisionId = 'dec:' + await digestOf(['recognizer-1', id], 32);
    const previous = heads.get(assertion.field)?.decision_id ?? null;
    decisions.push([decisionId, scopeKey, assertion.message, assertion.field, id, 'recognizer', null, null, at, previous, result.evidence]);
    // Alternatives (ambiguous work) are stored; the head points at the best-ranked one.
    if (!firstPerField.has(assertion.field)) {
      firstPerField.set(assertion.field, decisionId);
      headRows.push([scopeKey, assertion.message, assertion.field, decisionId, 0, at]);
    }
  }
  const statements = [
    ...insertMany(db, 'annotation', ['annotation_id', 'scope_key', 'run_key', 'seq', 'message_id', 'evidence_digest', 'candidate', 'field', 'value',
      'state', 'confidence', 'method', 'method_version', 'provenance', 'recognition_id', 'created_at'], annotations, 'ON CONFLICT (annotation_id) DO NOTHING'),
    ...insertMany(db, 'annotation_decision', ['decision_id', 'scope_key', 'message_id', 'field', 'annotation_id', 'kind', 'reviewer', 'reason', 'at',
      'previous', 'evidence_digest'], decisions, 'ON CONFLICT (decision_id) DO NOTHING'),
    ...insertMany(db, 'annotation_head', ['scope_key', 'message_id', 'field', 'decision_id', 'human', 'updated_at'], headRows,
      `ON CONFLICT (scope_key, message_id, field) DO UPDATE SET decision_id = excluded.decision_id, updated_at = excluded.updated_at
       WHERE annotation_head.human = 0 AND annotation_head.decision_id IS NOT excluded.decision_id`),
    db.prepare(`DELETE FROM annotation_head WHERE scope_key = ? AND message_id = ? AND human = 0
      AND field NOT IN (${[...firstPerField.keys(), ''].map(() => '?').join(', ')})`).bind(scopeKey, occurrence.messageId, ...firstPerField.keys(), ''),
    ...insertMany(db, 'recognition_candidate', ['recognition_id', 'scope_key', 'message_id', 'evidence_digest', 'rank', 'candidate', 'work_key',
      'alias_id', 'score', 'signals'], result.candidates.map(item => [recognitionId, scopeKey, occurrence.messageId, result.evidence, item.rank,
      item.candidate, item.workKey, item.aliasId, item.score, JSON.stringify(item.signals)]), 'ON CONFLICT DO NOTHING'),
    ...insertMany(db, 'occurrence_attribute', ['scope_key', 'message_id', 'evidence_digest', 'rules', 'attributes'],
      result.attributes.length ? [[scopeKey, occurrence.messageId, result.evidence, rules, JSON.stringify(result.attributes.map(({ attribute, value, rule, start, end }) =>
        ({ attribute, value, rule, start, end })))]] : [], 'ON CONFLICT DO NOTHING'),
    db.prepare(`INSERT INTO recognition_input (scope_key, message_id, evidence_digest, recognizer, rules, alias_digest, title_key, recognition_id,
        outcome, reason, updated_at) VALUES (?, ?, ?, ?, ?, 'current', ?, ?, ?, ?, ?)
      ON CONFLICT (scope_key, message_id) DO UPDATE SET evidence_digest = excluded.evidence_digest, recognizer = excluded.recognizer,
        rules = excluded.rules, alias_digest = 'current', title_key = excluded.title_key, recognition_id = excluded.recognition_id,
        outcome = excluded.outcome, reason = excluded.reason, updated_at = excluded.updated_at`)
      .bind(scopeKey, occurrence.messageId, result.evidence, recognizer, rules, result.titleKey, recognitionId, result.outcome, result.reason, at),
  ];
  return { statements, writes: annotations.length + decisions.length + headRows.length + result.candidates.length + (result.attributes.length ? 1 : 0) + 2 };
}

export async function headsFor(db, scopeKey, messages) {
  const result = new Map(messages.map(message => [message, new Map()]));
  if (!messages.length) return result;
  const rows = await db.prepare(`SELECT * FROM annotation_head WHERE scope_key = ? AND message_id IN (SELECT value FROM json_each(?))`)
    .bind(scopeKey, JSON.stringify(messages)).all();
  for (const row of rows.results) result.get(row.message_id).set(row.field, row);
  return result;
}

// The contract record of an annotation under a decision.
export function contractRecord(annotation, decision) {
  return { schema: contractSchema, id: annotation.annotation_id, scope: annotation.scope_key, run: annotation.run_key, seq: annotation.seq,
    message: annotation.message_id, candidate: annotation.candidate, field: annotation.field, value: JSON.parse(annotation.value),
    state: annotation.state, confidence: annotation.confidence, provenance: JSON.parse(annotation.provenance),
    decision: { id: decision.decision_id, at: decision.at, previous: decision.previous, ...(decision.reviewer && { reviewer: decision.reviewer }) } };
}

// ---- Human decisions -----------------------------------------------------------------------------------------
//
// decide() commits one immutable decision and moves the field head with a compare-and-swap on `expected` (the
// head the reviewer saw; null when there was none). A stale decision fails with 'conflict' and changes nothing.
// `decisionId` is the client's idempotency key: retrying a lost response returns the stored outcome.
//   confirm  the target annotation's value, now confirmed by the reviewer
//   reject   the target annotation's value is wrong for this evidence (it is never regenerated from it)
//   correct  a reviewer-supplied value replaces the head (the previous head value is rejected on this evidence)
// This module has no route: the review service (Sol, IV-B) must call it behind owner authentication.
export async function decide(db, request) {
  const { scopeKey, messageId, field, expected = null, action, reviewer, reason = null, decisionId, at, owner, authorized } = request;
  if (!decisionFields.includes(field) || !['confirm', 'reject', 'correct'].includes(action) || typeof reviewer !== 'string' || !reviewer.trim() ||
      reviewer.length > 240 || typeof decisionId !== 'string' || !/^dec:[\w-]{3,64}$/.test(decisionId) || !Number.isSafeInteger(at) ||
      !Number.isSafeInteger(messageId) || messageId <= 0 || (reason !== null && (typeof reason !== 'string' || reason.length > 500)) ||
      (expected !== null && typeof expected !== 'string')) return { error: 'invalid_request' };
  if (typeof authorized !== 'function' || await authorized() !== true) return { error: 'denied' };
  const existing = await db.prepare('SELECT * FROM annotation_decision WHERE decision_id = ?').bind(decisionId).first();
  if (existing) {
    if (existing.scope_key !== scopeKey || existing.message_id !== messageId || existing.field !== field || existing.kind !== action) return { error: 'invalid_request' };
    const head = await db.prepare('SELECT decision_id FROM annotation_head WHERE scope_key = ? AND message_id = ? AND field = ?').bind(scopeKey, messageId, field).first('decision_id');
    return { outcome: head === decisionId ? 'applied' : 'superseded', replay: true, decision: decisionId };
  }
  // The occurrence as it is now in the registry: the evidence the decision is bound to.
  const scope = await db.prepare('SELECT origin, channel_id, topic_id FROM scope WHERE scope_key = ?').bind(scopeKey).first();
  if (!scope) return { error: 'not_found' };
  const row = await db.prepare(`SELECT * FROM occurrence WHERE origin = ? AND channel_id = ? AND topic_id IS ? AND message_id = ?`)
    .bind(scope.origin, scope.channel_id, scope.topic_id, messageId).first();
  if (!row) return { error: 'not_found' };
  const evidence = await evidenceDigest({ origin: row.origin, channelId: row.channel_id, topicId: row.topic_id, messageId, kind: row.kind,
    filename: row.filename, sizeBytes: row.size_bytes, albumId: row.album_id });
  const current = await db.prepare(`SELECT h.decision_id, a.* FROM annotation_head h JOIN annotation_decision d ON d.decision_id = h.decision_id
    JOIN annotation a ON a.annotation_id = d.annotation_id WHERE h.scope_key = ? AND h.message_id = ? AND h.field = ?`).bind(scopeKey, messageId, field).first();
  if ((current?.decision_id ?? null) !== expected) return { error: 'conflict', head: current?.decision_id ?? null };
  let target;
  if (action === 'correct') {
    target = { scope_key: scopeKey, run_key: request.run, seq: request.seq, message_id: messageId, candidate: request.candidate,
      field, value: JSON.stringify(request.value), evidence_digest: evidence };
  } else {
    target = await db.prepare('SELECT * FROM annotation WHERE annotation_id = ? AND scope_key = ? AND message_id = ? AND field = ?')
      .bind(request.annotationId ?? '', scopeKey, messageId, field).first();
    if (!target) return { error: 'not_found' };
    // A decision is bound to the evidence it was made on: the target must be about the occurrence as it is now.
    if (target.evidence_digest !== evidence) return { error: 'evidence_changed' };
  }
  const reviewed = { scope: scopeKey, run: target.run_key, seq: target.seq, message: messageId, candidate: target.candidate, field,
    value: JSON.parse(target.value), state: action === 'reject' ? 'rejected' : 'confirmed', confidence: 1,
    provenance: { method: reviewMethod, version: reviewVersion, evidence: 'evidence:' + evidence, basedOn: target.annotation_id ?? null,
      ...(action === 'correct' && { corrects: current?.annotation_id ?? null }) } };
  const record = { schema: contractSchema, id: 'pending', ...reviewed, decision: { id: decisionId, at, previous: expected, reviewer } };
  if (!validateAnnotation(record)) return { error: 'invalid_request' };
  const id = await annotationId(reviewed, evidence);
  const statements = [
    approvalFence(db, scopeKey, owner),
    // Compare-and-swap: the head must still be what the reviewer saw.
    expected === null ?
      db.prepare('INSERT INTO lease_fence (ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM annotation_head WHERE scope_key = ? AND message_id = ? AND field = ?)')
        .bind(scopeKey, messageId, field) :
      db.prepare('INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM annotation_head WHERE scope_key = ? AND message_id = ? AND field = ? AND decision_id = ?)')
        .bind(scopeKey, messageId, field, expected),
    db.prepare(`INSERT INTO annotation (annotation_id, scope_key, run_key, seq, message_id, evidence_digest, candidate, field, value, state, confidence,
      method, method_version, provenance, recognition_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT DO NOTHING`)
      .bind(id, scopeKey, reviewed.run, reviewed.seq, messageId, evidence, reviewed.candidate, field, JSON.stringify(reviewed.value), reviewed.state, 1,
        reviewMethod, reviewVersion, JSON.stringify(reviewed.provenance), at),
    db.prepare(`INSERT INTO annotation_decision (decision_id, scope_key, message_id, field, annotation_id, kind, reviewer, reason, at, previous, evidence_digest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(decisionId, scopeKey, messageId, field, id, action, reviewer, reason, at, expected, evidence),
    db.prepare(`INSERT INTO annotation_head (scope_key, message_id, field, decision_id, human, updated_at) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT (scope_key, message_id, field) DO UPDATE SET decision_id = excluded.decision_id, human = 1, updated_at = excluded.updated_at`)
      .bind(scopeKey, messageId, field, decisionId, at),
    revisionBump(db, scopeKey, at),
  ];
  const rejectedValue = action === 'reject' ? target.value : action === 'correct' && current && current.value !== target.value ? current.value : null;
  if (rejectedValue !== null) statements.push(db.prepare(`INSERT INTO annotation_rejection (scope_key, message_id, field, value, evidence_digest, decision_id)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(scopeKey, messageId, field, rejectedValue, evidence, decisionId));
  try {
    await db.batch(statements);
  } catch (error) {
    if (!/lease_lost/.test(String(error?.message ?? error))) throw error;
    const head = await db.prepare('SELECT decision_id FROM annotation_head WHERE scope_key = ? AND message_id = ? AND field = ?').bind(scopeKey, messageId, field).first('decision_id');
    const approved = await db.prepare('SELECT 1 AS ok FROM approved_scope WHERE scope_key = ? AND revoked_at IS NULL').bind(scopeKey).first('ok');
    return approved ? { error: 'conflict', head: head ?? null } : { error: 'denied' };
  }
  return { outcome: 'applied', decision: decisionId, annotation: id, previous: expected };
}

// Full history of one field of an occurrence, oldest first (review service only: includes reviewers).
export async function fieldHistory(db, scopeKey, messageId, field) {
  const rows = await db.prepare(`SELECT d.*, a.value, a.state, a.method, a.method_version FROM annotation_decision d JOIN annotation a ON a.annotation_id = d.annotation_id
    WHERE d.scope_key = ? AND d.message_id = ? AND d.field = ? ORDER BY d.at, d.decision_id`).bind(scopeKey, messageId, field).all();
  return rows.results.map(row => ({ decision: row.decision_id, kind: row.kind, reviewer: row.reviewer, reason: row.reason, at: row.at,
    previous: row.previous, value: JSON.parse(row.value), state: row.state, method: row.method, version: row.method_version }));
}

export { recognizerMethod };
