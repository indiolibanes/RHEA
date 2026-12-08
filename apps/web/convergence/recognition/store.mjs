// Persistence of recognition results and human decisions (Foundation IV-A), on the Convergence D1 schema
// (migration 0006). Every write is fenced by the scope's current approval; human decisions additionally by a
// compare-and-swap on the field head they replace. Rows are immutable except the head pointer, the per-scope
// revision and the incremental bookkeeping (recognition_input, recognition_run).
import { validateAnnotation } from '../../../../docs/contracts/foundation-iv-annotation.mjs';
import { annotationId, contractSchema, digestOf, evidenceDigest, recognizerMethod } from './assertions.mjs';
import { annotationRow, computedField } from './computed.mjs';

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
export function budgetReservation(db,rows,at,{dailyRows:limit=5000,reserve=2000}={}) {
  const day = new Date(at).toISOString().slice(0,10);
  return [
    db.prepare('INSERT INTO budget_day(day,limit_rows,updated_at) VALUES(?,?,?) ON CONFLICT DO NOTHING').bind(day,limit,at),
    db.prepare(`INSERT INTO review_budget_fence(ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM budget_day
      WHERE day=? AND exhausted_at IS NULL AND max(estimated,reported)+?<=min(limit_rows,?)-?)`).bind(day,rows,limit,reserve),
    db.prepare('UPDATE budget_day SET estimated=estimated+?,updated_at=? WHERE day=?').bind(rows,at,day)];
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
export async function grantFor(db, scopeKey, context) {
  if (typeof context?.principal !== 'string' || !context.principal.trim() || context.principal.length > 240 ||
      typeof context.owner !== 'string' || !context.owner || typeof scopeKey !== 'string' || !scopeKey ||
      typeof context.authorized !== 'function') return null;
  try {
    if (await context.authorized(context.principal, scopeKey) !== true) return null;
  } catch { return null; }
  return db.prepare(`SELECT g.grant_id FROM review_grant g JOIN approved_scope a USING(scope_key)
    WHERE g.scope_key=? AND a.approved_by=? AND a.revoked_at IS NULL`).bind(scopeKey,context.owner).first('grant_id');
}

// Sources are selected by the host. Every selected grant is sampled again before disclosure.
export async function sourceGrants(db, key, context, knownGrant = null) {
  const sources = context.sources ?? new Set([key]);
  if (!(sources instanceof Set) || sources.size > 200) return null;
  const pins = new Map();
  for (const scope of new Set([key, ...sources])) {
    const generation = scope === key && knownGrant ? knownGrant : await grantFor(db,scope,context);
    if (!generation) return null;
    pins.set(scope,generation);
  }
  return pins;
}
export async function grantsCurrent(db, pins, context) {
  for (const [scope, generation] of pins) if (await grantFor(db,scope,context) !== generation) return false;
  return true;
}

// The server supplies identity, clock and verifier separately from the client payload.
export async function decide(db, request, context) {
  const { scopeKey, messageId, field, expected = null, action, reason = null, decisionId: clientKey } = request;
  const grant = await grantFor(db, scopeKey, context);
  if (!grant || (context.expectedGrant && context.expectedGrant !== grant)) return { error: 'denied' };
  const pins = await sourceGrants(db,scopeKey,context,grant);
  if (!pins || pins.get(scopeKey) !== grant) return { error: 'denied' };
  const reviewer = context.principal;
  const at = context.now?.() ?? Date.now();
  const finish = async result => await grantsCurrent(db,pins,context) ? result : { error: 'denied' };
  const common = ['scopeKey','messageId','field','expected','action','reason','decisionId'];
  const keys = action === 'correct' ? [...common,'candidate','value','run','seq'] : [...common,'annotationId'];
  if (Object.keys(request).some(key => !keys.includes(key)) || !decisionFields.includes(field) ||
      !['confirm','reject','correct'].includes(action) || !Number.isSafeInteger(messageId) || messageId <= 0 ||
      typeof clientKey !== 'string' || !/^dec:[\w-]{3,64}$/.test(clientKey) ||
      (reason !== null && (typeof reason !== 'string' || reason.length > 500)) ||
      (expected !== null && typeof expected !== 'string') ||
      (action === 'correct' ? !['string','number'].includes(typeof request.value) || typeof request.candidate !== 'string' ||
       typeof request.run !== 'string' || !Number.isSafeInteger(request.seq) : typeof request.annotationId !== 'string')) {
    return finish({ error: 'invalid_request' });
  }
  const hash = await digestOf([1,scopeKey,messageId,field,expected,action,reason,request.annotationId ?? null,
    request.run ?? null,request.seq ?? null,request.candidate ?? null,request.value ?? null],64);
  const lookup = () => db.prepare(`SELECT r.*, h.decision_id AS head FROM review_receipt r
    JOIN annotation_decision d ON d.decision_id=r.decision_id
    LEFT JOIN annotation_head h ON h.scope_key=d.scope_key AND h.message_id=d.message_id AND h.field=d.field
    WHERE r.principal=? AND r.scope_key=? AND r.client_key=?`).bind(reviewer,scopeKey,clientKey).first();
  const replay = receipt => finish(receipt.grant_id !== grant ? {error:'denied'} :
    receipt.request_hash !== hash ? {error:'invalid_request'} :
    {outcome:receipt.head === receipt.decision_id ? 'applied' : 'superseded', replay:true, decision:receipt.decision_id});
  const existing = await lookup();
  if (existing) return replay(existing);
  const decisionId = 'dec:' + crypto.randomUUID();
  // The occurrence as it is now in the registry: the evidence the decision is bound to.
  const scope = await db.prepare('SELECT * FROM scope WHERE scope_key = ? AND available=1 AND published_run=history_run AND published_seq=history_seq').bind(scopeKey).first();
  if (!scope) return finish({ error: 'evidence_changed' });
  const row = await db.prepare(`SELECT * FROM occurrence WHERE origin = ? AND channel_id = ? AND topic_id IS ? AND message_id = ?`)
    .bind(scope.origin, scope.channel_id, scope.topic_id, messageId).first();
  if (!row || row.removed_run !== null) return finish({ error: 'not_found' });
  const evidence = await evidenceDigest({ origin: row.origin, channelId: row.channel_id, topicId: row.topic_id, messageId, kind: row.kind,
    filename: row.filename, sizeBytes: row.size_bytes, albumId: row.album_id });
  let current = await db.prepare(`SELECT h.decision_id, a.* FROM annotation_head h JOIN annotation_decision d ON d.decision_id = h.decision_id
    JOIN annotation a ON a.annotation_id = d.annotation_id WHERE h.scope_key = ? AND h.message_id = ? AND h.field = ?`).bind(scopeKey, messageId, field).first();
  // Foundation IV-B: no stored head, but the reviewer saw a computed one. It is recomputed here from the stored
  // evidence and the reviewer's authorized alias sources; it must be exactly the head the reviewer saw. It is then
  // materialized in the decision's own batch, fenced by the processing gate and the catalog revisions.
  let computed = null;
  if (!current && expected !== null) {
    computed = await computedField(db, { scopeKey, row, field, sources: context.sources, rejectionsFor, at });
    if (computed?.head.decisionId === expected && computed.evidence === evidence) {
      current = { decision_id: expected, ...annotationRow(computed.head, { evidence, at }) };
    } else computed = null;
  }
  if ((current?.decision_id ?? null) !== expected) {
    const concurrent = await lookup();
    return concurrent ? replay(concurrent) : finish({error:'conflict'});
  }
  let target;
  if (action === 'correct') {
    if (request.run !== scope.published_run || request.seq !== scope.published_seq) return finish({error:'evidence_changed'});
    target = { scope_key: scopeKey, run_key: request.run, seq: request.seq, message_id: messageId, candidate: request.candidate,
      field, value: JSON.stringify(request.value), evidence_digest: evidence };
  } else {
    target = await db.prepare('SELECT * FROM annotation WHERE annotation_id = ? AND scope_key = ? AND message_id = ? AND field = ?')
      .bind(request.annotationId ?? '', scopeKey, messageId, field).first();
    // A computed alternative (an ambiguous work, for instance) of the head the reviewer saw.
    const alternative = computed?.entries.find(entry => entry.id === request.annotationId);
    if (!target && alternative) target = annotationRow(alternative, { evidence, at });
    if (!target) return finish({ error: 'not_found' });
    // A decision is bound to the evidence it was made on: the target must be about the occurrence as it is now.
    if (target.evidence_digest !== evidence) return finish({ error: 'evidence_changed' });
  }
  const reviewed = { scope: scopeKey, run: target.run_key, seq: target.seq, message: messageId, candidate: target.candidate, field,
    value: JSON.parse(target.value), state: action === 'reject' ? 'rejected' : 'confirmed', confidence: 1,
    provenance: { method: reviewMethod, version: reviewVersion, evidence: 'evidence:' + evidence, basedOn: target.annotation_id ?? null,
      ...(action === 'correct' && { corrects: current?.annotation_id ?? null }) } };
  const record = { schema: contractSchema, id: 'pending', ...reviewed, decision: { id: decisionId, at, previous: expected, reviewer } };
  if (!validateAnnotation(record)) return finish({ error: 'invalid_request' });
  const id = await annotationId(reviewed, evidence);
  const statements = [
    db.prepare(`INSERT INTO lease_fence(ok) SELECT 0 WHERE NOT EXISTS (
      SELECT 1 FROM review_grant g JOIN approved_scope a USING(scope_key)
      WHERE g.scope_key=? AND g.grant_id=? AND a.revoked_at IS NULL AND a.approved_by=?)`)
      .bind(scopeKey,grant,context.owner),
    db.prepare(`INSERT INTO lease_fence(ok) SELECT 0 WHERE NOT EXISTS (
      SELECT 1 FROM scope s JOIN occurrence o ON o.scope_key=s.scope_key WHERE s.scope_key=?
      AND s.available=1 AND s.published_run=? AND s.published_seq=? AND s.history_run=s.published_run AND s.history_seq=s.published_seq
      AND o.message_id=? AND o.removed_run IS NULL AND o.kind IS ? AND o.filename IS ? AND o.size_bytes IS ? AND o.album_id IS ?
      AND o.last_seen_at=? AND o.last_run=?)`).bind(scopeKey,scope.published_run,scope.published_seq,messageId,row.kind,row.filename,
        row.size_bytes,row.album_id,row.last_seen_at,row.last_run),
    ...(computed ? [...computed.fences, ...computed.materialize] : []),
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
    db.prepare(`INSERT INTO review_receipt(principal,scope_key,client_key,grant_id,request_hash,decision_id)
      VALUES(?,?,?,?,?,?)`).bind(reviewer,scopeKey,clientKey,grant,hash,decisionId),
    revisionBump(db, scopeKey, at),
  ];
  const rejectedValue = action === 'reject' ? target.value : action === 'correct' && current && current.value !== target.value ? current.value : null;
  if (rejectedValue !== null) statements.push(db.prepare(`INSERT INTO annotation_rejection (scope_key, message_id, field, value, evidence_digest, decision_id)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(scopeKey, messageId, field, rejectedValue, evidence, decisionId));
  if (await grantFor(db,scopeKey,context) !== grant) return {error:'denied'};
  // Reserve conservatively inside the same batch, so a failed CAS consumes no budget.
  for (const [scope, generation] of pins) if (scope !== scopeKey) {
    statements.unshift(db.prepare(`INSERT INTO lease_fence(ok) SELECT 0 WHERE NOT EXISTS
      (SELECT 1 FROM review_grant g JOIN approved_scope a USING(scope_key) WHERE g.scope_key=? AND g.grant_id=?
        AND a.approved_by=? AND a.revoked_at IS NULL)`).bind(scope,generation,context.owner));
  }
  statements.unshift(...budgetReservation(db,32 + (computed?.entries.length ?? 0) * 12,at,context.budget));
  try {
    await db.batch(statements);
  } catch (error) {
    if (await grantFor(db,scopeKey,context) !== grant) return {error:'denied'};
    const committed = await lookup();
    if (committed) return replay(committed);
    if (/review_quota/.test(String(error?.message))) return finish({error:'waiting_quota'});
    if (!/lease_lost|constraint/i.test(String(error?.message))) throw error;
    return finish({error:'conflict'});
  }
  return finish({ outcome: 'applied', decision: decisionId, annotation: id, previous: expected });
}

// Legacy records have no proven transition order. New events exist only for committed head changes.
export async function fieldHistory(db, scopeKey, messageId, field, context) {
  const grant = await grantFor(db,scopeKey,context);
  if (!grant) return {error:'denied'};
  const rows = await db.prepare(`WITH events AS (
    SELECT d.decision_id AS successor,d.previous,NULL AS seq,'legacy' AS origin FROM review_legacy l
    JOIN annotation_decision d USING(decision_id) WHERE d.scope_key=?1 AND d.message_id=?2 AND d.field=?3
    UNION ALL SELECT successor,previous,seq,'causal' FROM review_transition WHERE scope_key=?1 AND message_id=?2 AND field=?3)
    SELECT e.*,d.kind,d.reviewer,d.reason,d.at,a.value,a.state,a.method,a.method_version FROM events e
    LEFT JOIN annotation_decision d ON d.decision_id=e.successor LEFT JOIN annotation a ON a.annotation_id=d.annotation_id
    ORDER BY e.seq,e.successor`).bind(scopeKey,messageId,field).all();
  if (await grantFor(db,scopeKey,context) !== grant) return {error:'denied'};
  return rows.results.map(row => ({decision:row.successor,kind:row.kind ?? 'withdraw',previous:row.previous,
    origin:row.origin,sequence:row.seq,reviewer:row.reviewer,reason:row.reason,at:row.at,state:row.state,method:row.method,version:row.method_version,value:JSON.parse(row.value)}));
}

export { recognizerMethod };
