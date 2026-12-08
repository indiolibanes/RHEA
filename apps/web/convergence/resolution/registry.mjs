// Logical identity registry (Foundation IV-B, migration 0008). Library code: no route, no MCP tool.
//
// Entities have stable ids that never come from titles: a work is its recognizer work key ('work:...'), a release
// its release key ('release:...'), editions, seasons and episodes explicit ids under their work. Every change is an
// immutable human decision (logical_decision) that moves the entity head by compare-and-swap on its version, with an
// idempotency receipt per principal, scope and client key, inside one fenced D1 batch with a budget reservation.
//
//   promote    create a work entity from a confirmed occurrence decision (title equality never promotes)
//   merge      redirect an entity to another (homonyms stay distinct unless a reviewer merges them)
//   split      create a new entity from an existing one; occurrences move by per-occurrence decisions (decideBatch)
//   correct    change known attributes (never inventing unknown ones)
//   reject     the entity is wrong; it stays in history
//   restore    undo a merge or a rejection: a new decision, nothing deleted
//   alias      bind authorized alias versions to the entity
//   numbering  confirm or reject a numbering correspondence (numbering.mjs)
//   release    confirm a release version observed on an occurrence (releases.mjs)
import { digestOf, evidenceDigest } from '../recognition/assertions.mjs';
import { budgetReservation, grantFor } from '../recognition/store.mjs';

export const logicalOps = ['promote', 'merge', 'split', 'correct', 'reject', 'restore', 'alias', 'numbering', 'release'];
export const entityKinds = ['work', 'edition', 'season', 'episode', 'release'];
export const entityPattern = /^(work|edition|season|episode|release):[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const attributeNames = { category: ['series', 'movie', 'ova', 'special', 'unclassified'], year: 'year', seasons: 'count', title: 'text', season: 'count',
  episode: 'number', label: 'text' };
export const registryLimits = Object.freeze({ redirectDepth: 16, aliasesPerDecision: 32, splitOccurrences: 100, payloadBytes: 8_000 });

export function validAttributes(attributes) {
  if (attributes === undefined) return true;
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return false;
  return Object.entries(attributes).every(([name, value]) => {
    const rule = Object.hasOwn(attributeNames, name) && attributeNames[name];
    if (!rule) return false;
    if (Array.isArray(rule)) return rule.includes(value);
    if (rule === 'year') return Number.isSafeInteger(value) && value >= 1900 && value <= 2100;
    if (rule === 'count') return Number.isSafeInteger(value) && value >= 0 && value <= 9999;
    if (rule === 'number') return Number.isFinite(value) && value >= 0 && value <= 99_999;
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 240;
  });
}

const fence = (db, sql, ...values) => db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE ${sql}`).bind(...values);
const grantFence = (db, scopeKey, grant, owner) => fence(db, `NOT EXISTS (SELECT 1 FROM review_grant g JOIN approved_scope a USING (scope_key)
  WHERE g.scope_key = ? AND g.grant_id = ? AND a.revoked_at IS NULL AND a.approved_by = ?)`, scopeKey, grant, owner);

export async function entityHead(db, entityId) {
  return db.prepare(`SELECT e.*, h.decision_id, h.version, h.state, h.redirect FROM logical_entity e LEFT JOIN logical_head h USING (entity_id)
    WHERE e.entity_id = ?`).bind(entityId).first();
}

// Follows merge redirects whose deciding scope is in `scopes` (the reader's authorized scopes). Bounded, cycle-safe.
export async function resolveEntity(db, entityId, scopes) {
  const path = [entityId];
  let current = entityId;
  for (let depth = 0; depth < registryLimits.redirectDepth; depth++) {
    const row = await db.prepare(`SELECT h.state, h.redirect, d.scope_key, e.scope_key AS origin_scope, t.scope_key AS target_scope FROM logical_head h JOIN logical_decision d ON d.decision_id = h.decision_id JOIN logical_entity e ON e.entity_id=h.entity_id LEFT JOIN logical_entity t ON t.entity_id=h.redirect
      WHERE h.entity_id = ?`).bind(current).first();
    if (row && (!scopes.has(row.scope_key) || !scopes.has(row.origin_scope) || (row.redirect && !scopes.has(row.target_scope)))) {
      return { entity: current, state: 'unregistered', path };
    }
    if (!row || row.state !== 'merged' || !scopes.has(row.scope_key) || path.includes(row.redirect)) {
      return { entity: current, state: row?.state ?? 'unregistered', path };
    }
    current = row.redirect;
    path.push(current);
  }
  return { entity: current, state: 'redirect_limit', path };
}

export function validLogicalRequest(request) {
  const { scopeKey, entityId, op, expectedVersion = null, clientKey, reason = null } = request ?? {};
  const allowed = { promote: ['kind', 'parentId', 'attributes', 'basis', 'legacyWorkId'], merge: ['target'], split: ['into', 'attributes', 'occurrences'],
    correct: ['attributes'], reject: [], restore: [], alias: ['aliasIds'], numbering: ['entry'], release: ['parentId', 'release'] }[op];
  if (!Array.isArray(allowed) || typeof scopeKey !== 'string' || !scopeKey || !entityPattern.test(entityId ?? '') || typeof clientKey !== 'string' ||
      !/^lgd:[\w-]{3,64}$/.test(clientKey) || (reason !== null && (typeof reason !== 'string' || reason.length > 500)) ||
      (expectedVersion !== null && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1))) return false;
  const common = ['scopeKey', 'entityId', 'op', 'expectedVersion', 'clientKey', 'reason'];
  if (Object.keys(request).some(name => !common.includes(name) && !allowed.includes(name))) return false;
  if (JSON.stringify(request).length > registryLimits.payloadBytes) return false;
  switch (op) {
    case 'promote': return request.kind === 'work' && entityId.startsWith('work:') && expectedVersion === null && validAttributes(request.attributes) &&
      Object.keys(request.basis ?? {}).every(k => ['messageId', 'decision'].includes(k)) && request.basis?.messageId > 0 && Number.isSafeInteger(request.basis?.messageId) && typeof request.basis?.decision === 'string' &&
      (request.legacyWorkId === undefined || Number.isSafeInteger(request.legacyWorkId));
    case 'merge': return entityPattern.test(request.target ?? '') && request.target !== entityId && expectedVersion !== null;
    case 'split': return entityPattern.test(request.into ?? '') && request.into.split(':')[0] === entityId.split(':')[0] && request.into !== entityId &&
      validAttributes(request.attributes) && Array.isArray(request.occurrences) && request.occurrences.length <= registryLimits.splitOccurrences &&
      request.occurrences.every(item => Number.isSafeInteger(item?.messageId) && item.messageId > 0 && Object.keys(item).length === 1) && expectedVersion !== null;
    case 'correct': return validAttributes(request.attributes) && Object.keys(request.attributes ?? {}).length > 0 && expectedVersion !== null;
    case 'alias': return Array.isArray(request.aliasIds) && request.aliasIds.length > 0 && request.aliasIds.length <= registryLimits.aliasesPerDecision &&
      request.aliasIds.every(id => typeof id === 'string' && /^alias:[0-9a-f]{6,64}$/.test(id)) && expectedVersion !== null;
    case 'numbering': return entityId.startsWith('work:') && expectedVersion !== null && typeof request.entry === 'object' && request.entry !== null;
    case 'release': return entityId.startsWith('release:') && entityPattern.test(request.parentId ?? '') && request.parentId.startsWith('work:') &&
      Number.isSafeInteger(request.release?.version) && request.release.version >= 1 && Number.isSafeInteger(request.release?.messageId);
    default: return expectedVersion !== null;
  }
}

// Commits one logical decision. `extra(db, at, decisionId, state)` (used by numbering/releases) may add fences and
// rows; it returns { error } to refuse, or { statements, payload }.
export async function logicalDecision(db, request, context, extra = null) {
  const grant = await grantFor(db, request?.scopeKey, context);
  if (!grant) return { error: 'denied' };
  const pins = new Map([[request.scopeKey, grant]]);
  async function pin(scope) {
    if (pins.has(scope)) return true;
    const value = await grantFor(db, scope, context);
    if (value) pins.set(scope, value);
    return Boolean(value);
  }
  const finish = async result => {
    for (const [scope, generation] of pins) if (await grantFor(db, scope, context) !== generation) return { error: 'denied' };
    return result;
  };
  if (!validLogicalRequest(request) || (['release', 'numbering'].includes(request.op) && typeof extra !== 'function')) return finish({ error: 'invalid_request' });
  const { scopeKey, entityId, op, expectedVersion = null, clientKey, reason = null } = request;
  const at = context.now?.() ?? Date.now();
  const hash = await digestOf(['logical-1', request], 64);
  const lookup = () => db.prepare(`SELECT r.*, h.decision_id AS head FROM logical_receipt r JOIN logical_decision d ON d.decision_id = r.decision_id
    LEFT JOIN logical_head h ON h.entity_id = d.entity_id WHERE r.principal = ? AND r.scope_key = ? AND r.client_key = ?`)
    .bind(context.principal, scopeKey, clientKey).first();
  const splitPlan = () => ({ separation: 'planned', plan: request.occurrences.map(item => ({
    messageId: item.messageId, field: 'work', action: 'correct', value: request.into
  })) });
  const replay = receipt => finish(receipt.grant_id !== grant ? { error: 'denied' } : receipt.request_hash !== hash ? { error: 'invalid_request' } :
    { outcome: receipt.head === receipt.decision_id ? 'applied' : 'superseded', replay: true, decision: receipt.decision_id, ...(op === 'split' && receipt.head === receipt.decision_id && splitPlan()) });
  const current = await entityHead(db, entityId);
  if (current && !await pin(current.scope_key)) return { error: 'not_found' };
  for (const id of [request.target, request.parentId, current?.redirect].filter(Boolean)) {
    const related = await entityHead(db, id);
    if (!related || !await pin(related.scope_key)) return { error: 'not_found' };
  }
  const existing = await lookup();
  if (existing) return replay(existing);
  if ((current?.version ?? null) !== expectedVersion) return finish({ error: 'conflict' });
  if (op === 'release' ? false : op !== 'promote' && !current) return finish({ error: 'not_found' });
  const decisionId = 'lgd:' + crypto.randomUUID();
  const version = (expectedVersion ?? 0) + 1;
  let state = current?.state ?? 'active';
  let redirect = null;
  let target = null;
  let payload = {};
  const statements = [grantFence(db, scopeKey, grant, context.owner),
    expectedVersion === null ? fence(db, 'EXISTS (SELECT 1 FROM logical_head WHERE entity_id = ?)', entityId) :
      fence(db, 'NOT EXISTS (SELECT 1 FROM logical_head WHERE entity_id = ? AND version = ?)', entityId, expectedVersion)];
  const createEntity = (id, kind, parent, attributes, legacy = null) => db.prepare(`INSERT INTO logical_entity (entity_id, kind, parent_id, attributes,
    legacy_work_id, scope_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, kind, parent ?? null, JSON.stringify(attributes ?? {}), legacy, scopeKey, at);
  let created = null;

  if (op === 'promote') {
    // The basis must be a current human confirmation of this very work key on a current occurrence of this scope.
    const basis = await db.prepare(`SELECT a.value, a.state, a.evidence_digest FROM annotation_head h JOIN annotation_decision d ON d.decision_id = h.decision_id
      JOIN annotation a ON a.annotation_id = d.annotation_id WHERE h.scope_key = ? AND h.message_id = ? AND h.field = 'work' AND h.human = 1
      AND h.decision_id = ?`).bind(scopeKey, request.basis.messageId, request.basis.decision).first();
    if (!basis || basis.state !== 'confirmed' || JSON.parse(basis.value) !== entityId) return finish({ error: 'not_confirmed' });
    const observed = await currentEvidence(db, scopeKey, request.basis.messageId);
    if (!observed || observed.digest !== basis.evidence_digest) return finish({ error: 'evidence_changed' });
    statements.push(evidenceFence(db, scopeKey, observed));
    if (current) return finish({ error: 'conflict' });
    statements.push(fence(db, `NOT EXISTS (SELECT 1 FROM annotation_head WHERE scope_key = ? AND message_id = ? AND field = 'work' AND human = 1
      AND decision_id = ?)`, scopeKey, request.basis.messageId, request.basis.decision));
    created = createEntity(entityId, 'work', null, request.attributes, request.legacyWorkId ?? null);
    payload = { attributes: request.attributes ?? {}, basis: request.basis };
  } else if (op === 'merge') {
    const targetRow = await entityHead(db, request.target);
    if (!targetRow?.version) return finish({ error: 'not_found' });
    if (targetRow.kind !== current.kind) return finish({ error: 'invalid_request' });
    if (targetRow.scope_key !== scopeKey && !await grantFor(db, targetRow.scope_key, context)) return finish({ error: 'denied' });
    if (current.state !== 'active' || targetRow.state !== 'active') return finish({ error: 'conflict' });
    statements.push(fence(db, `NOT EXISTS (SELECT 1 FROM logical_head WHERE entity_id = ? AND version = ? AND state = 'active')`, request.target, targetRow.version));
    state = 'merged';
    redirect = target = request.target;
    payload = { target: request.target, targetVersion: targetRow.version };
  } else if (op === 'restore') {
    if (!['merged', 'rejected'].includes(current.state)) return finish({ error: 'conflict' });
    if (current.redirect) {
      // Restoring a merge must not create a cycle with merges made since: the old target must not point back here.
      statements.push(fence(db, `EXISTS (SELECT 1 FROM logical_head WHERE entity_id = ? AND redirect = ?)`, current.redirect, entityId));
    }
    state = 'active';
    payload = { restored: current.state, from: current.decision_id, ...(current.redirect && { unmerged: current.redirect }) };
  } else if (op === 'reject') {
    if (current.state !== 'active') return finish({ error: 'conflict' });
    state = 'rejected';
  } else if (op === 'correct') {
    if (current.state !== 'active') return finish({ error: 'conflict' });
    payload = { attributes: request.attributes };
  } else if (op === 'split') {
    if (current.state !== 'active') return finish({ error: 'conflict' });
    const occupied = await entityHead(db, request.into);
    if (occupied) return finish({ error: await pin(occupied.scope_key) ? 'conflict' : 'not_found' });
    target = request.into;
    payload = { into: request.into, occurrences: request.occurrences.map(item => item.messageId), attributes: request.attributes ?? {} };
    created = createEntity(request.into, current.kind, current.parent_id, request.attributes, null);
  } else if (op === 'alias') {
    const rows = (await db.prepare(`SELECT alias_id, source_scope, retired_at FROM recognition_alias WHERE alias_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(request.aliasIds)).all()).results;
    if (rows.length !== new Set(request.aliasIds).size || rows.some(row => row.retired_at !== null)) return finish({ error: 'not_found' });
    // An alias from a source the principal cannot see can never be bound (nor reveal that it exists).
    if (!(context.sources instanceof Set) || rows.some(row => !context.sources.has(row.source_scope))) return finish({ error: 'not_found' });
    for (const row of rows) {
      if (!await pin(row.source_scope)) return { error: 'not_found' };
      statements.push(fence(db, 'NOT EXISTS (SELECT 1 FROM recognition_alias WHERE alias_id=? AND source_scope=? AND retired_at IS NULL)', row.alias_id, row.source_scope));
    }
    if (current.state !== 'active') return finish({ error: 'conflict' });
    payload = { aliases: [...request.aliasIds].sort() };
  }
  let extraStatements = [];
  if (extra) {
    const added = await extra({ db, at, decisionId, current, scopeKey, grant });
    if (added.error) return finish({ error: added.error });
    extraStatements = added.statements;
    payload = { ...payload, ...added.payload };
    if (added.create) created = createEntity(entityId, added.create.kind, added.create.parent, added.create.attributes, null);
  }
  if (created) statements.push(created);
  statements.push(db.prepare(`INSERT INTO logical_decision (decision_id, entity_id, op, target_id, payload, principal, scope_key, previous, version, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(decisionId, entityId, op, target, JSON.stringify({ ...payload, ...(reason && { reason }) }),
      context.principal, scopeKey, current?.decision_id ?? null, version, at),
    db.prepare(`INSERT INTO logical_head (entity_id, decision_id, version, state, redirect) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (entity_id) DO UPDATE SET decision_id = excluded.decision_id, version = excluded.version, state = excluded.state,
      redirect = excluded.redirect`).bind(entityId, decisionId, version, state, redirect),
    db.prepare(`INSERT INTO logical_receipt (principal, scope_key, client_key, grant_id, request_hash, decision_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(context.principal, scopeKey, clientKey, grant, hash, decisionId));
  // Rows that reference the decision (numbering entries, release versions) follow it in the same batch.
  statements.push(...extraStatements);
  if (op === 'alias') statements.push(...request.aliasIds.map(id => db.prepare('INSERT INTO logical_alias (entity_id, alias_id, decision_id) VALUES (?, ?, ?)')
    .bind(entityId, id, decisionId)));
  if (op === 'split') {
    const splitId = 'lgd:' + crypto.randomUUID();
    statements.push(db.prepare(`INSERT INTO logical_decision (decision_id, entity_id, op, target_id, payload, principal, scope_key, previous, version, at)
      VALUES (?, ?, 'promote', ?, ?, ?, ?, NULL, 1, ?)`).bind(splitId, request.into, entityId, JSON.stringify({ splitFrom: entityId, split: decisionId }),
      context.principal, scopeKey, at),
    db.prepare(`INSERT INTO logical_head (entity_id, decision_id, version, state, redirect) VALUES (?, ?, 1, 'active', NULL)`).bind(request.into, splitId));
  }
  if (await grantFor(db, scopeKey, context) !== grant) return { error: 'denied' };
  for (const [scope, generation] of pins) if (scope !== scopeKey) statements.unshift(grantFence(db, scope, generation, context.owner));
  statements.unshift(...budgetReservation(db, 16 + statements.length * 4, at, context.budget));
  try {
    await db.batch(statements);
  } catch (error) {
    if (await grantFor(db, scopeKey, context) !== grant) return { error: 'denied' };
    const committed = await lookup();
    if (committed) return replay(committed);
    if (/review_quota/.test(String(error?.message))) return finish({ error: 'waiting_quota' });
    if (!/lease_lost|constraint/i.test(String(error?.message))) throw error;
    return finish({ error: 'conflict' });
  }
  return finish({ outcome: 'applied', decision: decisionId, version, state, ...(op === 'split' && splitPlan()) });
}

// Entity view for review: current state, effective attributes (creation + corrections, latest wins), aliases from
// authorized sources only, the redirect chain visible to the reader, and the full decision history.
export async function entityView(db, entityId, context, { scopes = new Set() } = {}) {
  const row = await entityHead(db, entityId);
  if (!row) return { error: 'not_found' };
  const grant = await grantFor(db, row.scope_key, context);
  if (!grant) return { error: 'not_found' };
  const history = (await db.prepare('SELECT * FROM logical_decision WHERE entity_id = ? ORDER BY version, at').bind(entityId).all()).results;
  const dependencies = new Set([row.scope_key, ...history.map(item => item.scope_key)]);
  const related = [...new Set([row.parent_id, ...history.map(item => item.target_id)].filter(Boolean))];
  if (related.length) {
    const entities = (await db.prepare('SELECT scope_key FROM logical_entity WHERE entity_id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(related)).all()).results;
    for (const entity of entities) dependencies.add(entity.scope_key);
  }
  const aliasSources = (await db.prepare(`SELECT DISTINCT a.source_scope FROM logical_alias l JOIN recognition_alias a USING(alias_id)
    WHERE l.entity_id=?`).bind(entityId).all()).results;
  for (const {source_scope} of aliasSources) {
    if (context.sources?.has(source_scope)) dependencies.add(source_scope);
  }
  const generations = new Map([[row.scope_key,grant]]);
  for (const scope of new Set([...dependencies, ...scopes])) {
    if (generations.has(scope)) continue;
    const generation = await grantFor(db,scope,context);
    if (generation) generations.set(scope,generation);
    else if (dependencies.has(scope)) return { error: 'not_found' };
  }
  const attributes = { ...JSON.parse(row.attributes) };
  for (const decision of history) if (decision.op === 'correct') Object.assign(attributes, JSON.parse(decision.payload).attributes);
  const aliases = (await db.prepare(`SELECT DISTINCT a.alias_id, a.text, a.kind, a.source_scope, a.rules_version FROM logical_alias l
    JOIN recognition_alias a USING (alias_id) WHERE l.entity_id = ? AND a.retired_at IS NULL ORDER BY a.alias_id`).bind(entityId).all()).results
    .filter(alias => context.sources instanceof Set && context.sources.has(alias.source_scope))
    .map(alias => ({ alias: alias.alias_id, text: alias.text, kind: alias.kind, rules: alias.rules_version }));
  const resolved = await resolveEntity(db, entityId, new Set(generations.keys()));
  for (const [scope, generation] of generations) if (await grantFor(db, scope, context) !== generation) return { error: 'not_found' };
  const visibleAliasIds = new Set(aliases.map(item => item.alias));
  const visibleHistory = history.filter(item => item.op !== 'alias' || JSON.parse(item.payload).aliases.every(id => visibleAliasIds.has(id)));
  const visibleDecisions = new Set(visibleHistory.map(item => item.decision_id));
  return { entity: entityId, kind: row.kind, parent: row.parent_id, state: row.state, version: row.version, attributes, aliases,
    resolved: resolved.entity, path: resolved.path,
    history: visibleHistory.map(decision => ({ decision: decision.decision_id, op: decision.op, target: decision.target_id, version: decision.version,
      previous: visibleDecisions.has(decision.previous) ? decision.previous : null, principal: decision.principal, at: decision.at, payload: JSON.parse(decision.payload) })) };
}

// The physical evidence digest of a current occurrence of a scope (null if not current).
export async function currentEvidence(db, scopeKey, messageId) {
  const scope = await db.prepare('SELECT * FROM scope WHERE scope_key = ? AND available = 1 AND published_run = history_run AND published_seq = history_seq')
    .bind(scopeKey).first();
  if (!scope) return null;
  const row = await db.prepare('SELECT * FROM occurrence WHERE origin = ? AND channel_id = ? AND topic_id IS ? AND message_id = ? AND removed_run IS NULL')
    .bind(scope.origin, scope.channel_id, scope.topic_id, messageId).first();
  if (!row) return null;
  return { row, scope, digest: await evidenceDigest({ origin: row.origin, channelId: row.channel_id, topicId: row.topic_id, messageId, kind: row.kind,
    filename: row.filename, sizeBytes: row.size_bytes, albumId: row.album_id }) };
}

export function evidenceFence(db, scopeKey, { row, scope }) {
  return fence(db, `NOT EXISTS (SELECT 1 FROM scope s JOIN occurrence o USING (scope_key)
    WHERE s.scope_key=? AND s.available=1 AND s.published_run=? AND s.published_seq=?
    AND s.history_run=s.published_run AND s.history_seq=s.published_seq AND o.message_id=?
    AND o.removed_run IS NULL AND o.kind IS ? AND o.filename IS ? AND o.size_bytes IS ?
    AND o.album_id IS ? AND o.last_run=? AND o.last_seen_at=?)`, scopeKey, scope.published_run,
    scope.published_seq, row.message_id, row.kind, row.filename, row.size_bytes, row.album_id, row.last_run, row.last_seen_at);
}

export { fence };

// Entities of a scope that no current occurrence supports any more (every occurrence whose human work decision
// resolved to them was removed, renamed or re-decided). Reported for review; never deleted or changed.
export async function orphanEntities(db, scopeKey, context) {
  const grant = await grantFor(db, scopeKey, context);
  if (!grant) return { error: 'denied' };
  const scope = await db.prepare('SELECT * FROM scope WHERE scope_key = ?').bind(scopeKey).first();
  const rows = (await db.prepare(`SELECT e.entity_id, h.state, h.version FROM logical_entity e JOIN logical_head h USING (entity_id)
    WHERE e.scope_key = ? AND e.kind = 'work' AND h.state = 'active' AND NOT EXISTS (
      SELECT 1 FROM annotation_head ah JOIN annotation_decision d ON d.decision_id = ah.decision_id JOIN annotation a ON a.annotation_id = d.annotation_id
      JOIN occurrence o ON o.origin = ? AND o.channel_id = ? AND o.topic_id IS ? AND o.message_id = ah.message_id AND o.removed_run IS NULL
      WHERE ah.scope_key = e.scope_key AND ah.field = 'work' AND ah.human = 1 AND a.state = 'confirmed' AND a.value = json_quote(e.entity_id))
    ORDER BY e.entity_id`).bind(scopeKey, scope?.origin ?? null, scope?.channel_id ?? null, scope?.topic_id ?? null).all()).results;
  return (await grantFor(db, scopeKey, context)) === grant ? rows.map(row => ({ entity: row.entity_id, state: row.state, version: row.version, status: 'orphaned' }))
    : { error: 'denied' };
}
