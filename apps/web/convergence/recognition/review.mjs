// Review services (Foundation IV-B). Library code for the future review host (Sol): no route, no MCP tool.
// Every function takes a server-built context { principal, owner, authorized(principal, scopeKey), now?, budget?,
// sources: Set of currently authorized alias source scopes } and proves the scope grant before reading and again
// before disclosing, exactly as decide() does.
import { digestOf, evidenceDigest } from './assertions.mjs';
import { aliasDigestOf, aliasIndexFor, gateOpen, interpretOccurrence, occurrenceOf } from './computed.mjs';
import { budgetReservation, decide, decisionFields, grantFor, grantsCurrent, sourceGrants, rejectionsFor } from './store.mjs';

export const reviewLimits = Object.freeze({ queuePage: 50, queueMax: 200, batchMax: 100, deferMaxMillis: 90 * 86_400_000 });
const queueOutcomes = ['ambiguous', 'weak', 'refused', 'invalid'];
// Must match the partial index predicate of recognition_input_queue (0008) so the index is used.
const queuePredicate = `(outcome IN ('ambiguous', 'weak', 'refused', 'invalid') OR reevaluation IS NOT NULL)`;

const guarded = async (db, key, context, read) => {
  const pins = await sourceGrants(db,key,context);
  if (!pins) return { error: 'denied' };
  const value = await read();
  return await grantsCurrent(db,pins,context) ? value : { error: 'denied' };
};

async function visibleCatalogDigest(db,key,context) {
  const {index} = await aliasIndexFor(db,context.sources ?? new Set([key]));
  return aliasDigestOf(index);
}
const eligibleRun = `recognition_id IN (SELECT recognition_id FROM recognition_run WHERE scope_key=? AND alias_digest=?)`;

// The queue, grouped by the folded title the recognizer read, largest groups first: one decision about a title
// usually settles many occurrences. Deferred items (until a future time) are left out. Keyset pagination on
// (count, title). Reasons: ambiguity, weak_match, refused, invalid, reevaluation.
export function reviewQueueGroups(db, key, context, { limit = reviewLimits.queuePage, after = null } = {}) {
  return guarded(db, key, context, async () => {
    const now = context.now?.() ?? Date.now();
    const size = Math.max(1, Math.min(reviewLimits.queueMax, limit));
    const rows = await db.prepare(`SELECT coalesce(title_key, '') AS title, count(*) AS n, min(message_id) AS first,
        group_concat(DISTINCT outcome) AS outcomes, sum(reevaluation IS NOT NULL) AS reevaluations
      FROM recognition_input r WHERE scope_key = ? AND ${eligibleRun} AND ${queuePredicate}
        AND NOT EXISTS (SELECT 1 FROM review_deferral f WHERE f.scope_key = r.scope_key AND f.message_id = r.message_id AND f.until_at > ?
          AND f.at = (SELECT max(at) FROM review_deferral g WHERE g.scope_key = r.scope_key AND g.message_id = r.message_id))
      GROUP BY coalesce(title_key, '')
      HAVING ? IS NULL OR n < ? OR (n = ? AND title > ?)
      ORDER BY n DESC, title LIMIT ?`).bind(key, key, await visibleCatalogDigest(db,key,context), now, after?.n ?? null, after?.n ?? null, after?.n ?? null, after?.title ?? '', size + 1).all();
    const groups = rows.results.slice(0, size).map(row => ({ title: row.title || null, count: row.n, first: row.first,
      reasons: [...new Set([...String(row.outcomes ?? '').split(',').filter(Boolean).map(reasonOf), ...(row.reevaluations ? ['reevaluation'] : [])])].sort() }));
    const last = groups.at(-1);
    return { groups, next: rows.results.length > size ? { n: last.count, title: last.title ?? '' } : null };
  });
}
const reasonOf = outcome => ({ ambiguous: 'ambiguity', weak: 'weak_match', refused: 'refused', invalid: 'invalid' })[outcome] ?? outcome;

// The occurrences of one queue group (same folded title), in message order.
export function reviewGroupItems(db, key, title, context, { limit = reviewLimits.queuePage, after = 0 } = {}) {
  return guarded(db, key, context, async () => {
    const rows = await db.prepare(`SELECT message_id, outcome, reason, reevaluation, updated_at FROM recognition_input WHERE scope_key = ?
      AND title_key IS ? AND ${eligibleRun} AND ${queuePredicate} AND message_id > ? ORDER BY message_id LIMIT ?`)
      .bind(key, title, key, await visibleCatalogDigest(db,key,context), after, Math.max(1, Math.min(reviewLimits.queueMax, limit))).all();
    return rows.results.map(row => ({ message: row.message_id, outcome: row.outcome, reason: row.reason,
      reevaluation: row.reevaluation ? JSON.parse(row.reevaluation) : null, updatedAt: row.updated_at }));
  });
}

// Everything a reviewer needs about one occurrence: per field the current head (stored human or recognizer head,
// or the computed head) with the ids a decision must send back as `expected`/`annotationId`, the alternatives,
// rejected values on this evidence, the re-evaluation marker, and suggestions learned from earlier decisions.
export function reviewItem(db, key, messageId, context) {
  return guarded(db, key, context, async () => {
    if (!Number.isSafeInteger(messageId) || messageId <= 0) return { error: 'invalid_request' };
    const scope = await db.prepare('SELECT * FROM scope WHERE scope_key = ? AND available = 1 AND published_run = history_run AND published_seq = history_seq')
      .bind(key).first();
    if (!scope) return { error: 'evidence_changed' };
    const row = await db.prepare('SELECT * FROM occurrence WHERE origin = ? AND channel_id = ? AND topic_id IS ? AND message_id = ? AND removed_run IS NULL')
      .bind(scope.origin, scope.channel_id, scope.topic_id, messageId).first();
    if (!row) return { error: 'not_found' };
    const occurrence = occurrenceOf(null, row);
    const evidence = await evidenceDigest(occurrence);
    const input = await db.prepare('SELECT * FROM recognition_input WHERE scope_key = ? AND message_id = ?').bind(key, messageId).first();
    const visibleDigest = await visibleCatalogDigest(db,key,context);
    const matchesRun = input && await db.prepare('SELECT 1 FROM recognition_run WHERE recognition_id=? AND alias_digest=?')
      .bind(input.recognition_id,visibleDigest).first();
    const stored = await db.prepare(`SELECT h.field, h.decision_id, h.human, d.kind, a.annotation_id, a.value, a.state, a.confidence, a.evidence_digest
      FROM annotation_head h JOIN annotation_decision d ON d.decision_id = h.decision_id JOIN annotation a ON a.annotation_id = d.annotation_id
      WHERE h.scope_key = ? AND h.message_id = ?`).bind(key, messageId).all();
    const rejected = (await rejectionsFor(db, key, new Map([[messageId, evidence]]))).get(messageId);
    const fields = {};
    for (const head of stored.results) {
      if (!matchesRun || head.evidence_digest !== evidence || (head.human === 0 && input?.mode === 'computed')) continue;
      fields[head.field] = { head: { decision: head.decision_id, annotation: head.annotation_id, value: JSON.parse(head.value), state: head.state,
        confidence: head.confidence, human: head.human === 1, kind: head.kind }, alternatives: [] };
    }
    const computed = gateOpen(input, evidence) && context.sources instanceof Set ? await interpretOccurrence({ scopeKey: key, run: scope.published_run,
      seq: scope.published_seq, occurrence, index: (await aliasIndexFor(db, context.sources)).index, rejected }) : null;
    for (const [field, entry] of computed?.fields ?? []) {
      const shaped = item => ({ annotation: item.id, value: item.assertion.value, state: item.assertion.state, confidence: item.assertion.confidence });
      if (fields[field]) {
        if (JSON.stringify(entry.head.assertion.value) !== JSON.stringify(fields[field].head.value)) {
          fields[field].reevaluation = { status: 'reevaluation_available', proposed: shaped(entry.head), reason: 'rules_or_aliases_disagree' };
        }
        continue;
      }
      fields[field] = { head: { decision: entry.head.decisionId, ...shaped(entry.head), human: false, kind: 'recognizer', computed: true },
        alternatives: entry.assertions.slice(1).map(shaped) };
    }
    for (const field of Object.keys(fields)) {
      const values = rejected.same.get(field);
      if (values?.size) fields[field].rejected = [...values].map(value => JSON.parse(value)).sort();
    }
    return { scope: key, message: messageId, filename: row.filename, outcome: computed?.outcome ?? (matchesRun ? input.outcome : null), mode: input?.mode ?? null,
      run: scope.published_run, seq: scope.published_seq, fields,
      suggestions: matchesRun && input?.title_key ? await learnedSuggestions(db, key, input.title_key, context, rejected.same.get('work')) : [] };
  });
}

// Works that reviewers confirmed or set for occurrences with the same folded title, in authorized scopes only. A
// suggestion is never a decision: it does not confirm anything, and a value rejected on this evidence is excluded.
export async function learnedSuggestions(db, key, titleKey, context, rejectedWorks = new Set()) {
  const scopes = [key, ...[...(context.sources ?? [])].filter(source => source !== key)];
  const pins = new Map();
  for (const scope of scopes.slice(0, 32)) {
    const grant = await grantFor(db, scope, context);
    if (grant) pins.set(scope, grant);
  }
  const authorized = [...pins.keys()];
  if (!authorized.length) return [];
  const rows = await db.prepare(`SELECT a.value, count(*) AS n FROM recognition_input r
    JOIN annotation_head h ON h.scope_key = r.scope_key AND h.message_id = r.message_id AND h.field = 'work' AND h.human = 1
    JOIN annotation_decision d ON d.decision_id = h.decision_id JOIN annotation a ON a.annotation_id = d.annotation_id
    WHERE r.scope_key IN (SELECT value FROM json_each(?)) AND r.title_key = ? AND d.kind IN ('confirm', 'correct') AND a.state = 'confirmed'
    GROUP BY a.value ORDER BY n DESC, a.value LIMIT 5`).bind(JSON.stringify(authorized), titleKey).all();
  for (const [scope, grant] of pins) if (await grantFor(db, scope, context) !== grant) return [];
  return rows.results.filter(row => !rejectedWorks?.has(row.value)).map(row => ({ work: JSON.parse(row.value), confirmations: row.n, basis: 'human_decisions' }));
}

// Postpones one occurrence until `until`. Idempotent per principal, scope and client key.
export async function deferItem(db, { scopeKey, messageId, until, reason = null, clientKey }, context) {
  const grant = await grantFor(db, scopeKey, context);
  if (!grant) return { error: 'denied' };
  const at = context.now?.() ?? Date.now();
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(until) || until <= at || until - at > reviewLimits.deferMaxMillis ||
      typeof clientKey !== 'string' || !/^def:[\w-]{3,64}$/.test(clientKey) || (reason !== null && (typeof reason !== 'string' || reason.length > 500))) {
    return { error: 'invalid_request' };
  }
  const id = 'def:' + await digestOf(['defer-2', context.principal, scopeKey, grant, clientKey], 32);
  const existing = await db.prepare('SELECT * FROM review_deferral WHERE deferral_id = ?').bind(id).first();
  if (existing) {
    const same = existing.message_id === messageId && existing.until_at === until && existing.reason === reason;
    return (await grantFor(db, scopeKey, context)) === grant ? (same ? { outcome: 'deferred', replay: true, deferral: id } : { error: 'invalid_request' }) : { error: 'denied' };
  }
  try {
    await db.batch([...budgetReservation(db, 8, at, context.budget),
      db.prepare(`INSERT INTO lease_fence(ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM review_grant g
        JOIN approved_scope a USING(scope_key) WHERE g.scope_key=? AND g.grant_id=? AND a.approved_by=? AND a.revoked_at IS NULL)`)
        .bind(scopeKey,grant,context.owner), db.prepare(`INSERT INTO review_deferral (deferral_id, scope_key, message_id, principal, until_at, reason, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, scopeKey, messageId, context.principal, until, reason, at)]);
  } catch (error) {
    if (/review_quota/.test(String(error?.message))) return { error: 'waiting_quota' };
    if (/lease_lost/.test(String(error?.message))) return { error: 'denied' };
    throw error;
  }
  return (await grantFor(db, scopeKey, context)) === grant ? { outcome: 'deferred', deferral: id } : { error: 'denied' };
}

// One bounded decision applied to many occurrences. Every item is an ordinary decide() call with its own CAS on its
// own head, its own idempotency receipt (`<batchKey>-<index>`), its own fences and its own budget reservation, so a
// batch never bypasses any of them. The result separates applied, conflicting, failed and not executed items; a
// batch is 'complete' only when every item was applied. Denial or quota exhaustion stops the remaining items.
export async function decideBatch(db, { scopeKey, batchKey, items }, context) {
  if (typeof batchKey !== 'string' || !/^[\w-]{3,40}$/.test(batchKey) || !Array.isArray(items) || !items.length || items.length > reviewLimits.batchMax) {
    return { error: 'invalid_request' };
  }
  const grant = await grantFor(db, scopeKey, context);
  if (!grant) return { error: 'denied' };
  const report = { applied: [], conflicts: [], failed: [], notExecuted: [] };
  let stopped = null;
  for (const [index, item] of items.entries()) {
    const identity = { index, scopeKey, messageId: item?.messageId, field: item?.field, expected: item?.expected ?? null };
    if (stopped) { report.notExecuted.push({ ...identity, reason: stopped }); continue; }
    if (!item || typeof item !== 'object' || !decisionFields.includes(item.field)) { report.failed.push({ ...identity, error: 'invalid_request' }); continue; }
    const result = await decide(db, { ...item, scopeKey, decisionId: `dec:${batchKey}-${index}` }, {...context, expectedGrant: grant});
    if (result.outcome) report.applied.push({ ...identity, decision: result.decision, outcome: result.outcome, replay: result.replay === true });
    else if (result.error === 'conflict') report.conflicts.push({ ...identity, error: 'conflict' });
    else if (result.error === 'denied' || result.error === 'waiting_quota') {
      stopped = result.error;
      report.notExecuted.push({ ...identity, reason: result.error });
    } else report.failed.push({ ...identity, error: result.error });
  }
  // A replayed item whose decision was later superseded is reported as such, never as a current success.
  const current = report.applied.filter(item => item.outcome === 'applied').length;
  const outcome = current === items.length ? 'complete' : stopped ? 'stopped' : report.applied.length ? 'partial' : 'none_applied';
  if (await grantFor(db, scopeKey, context) !== grant) return { error: 'denied' };
  return { outcome, total: items.length, ...report, ...(stopped && { stoppedBy: stopped }) };
}

export { queueOutcomes };
