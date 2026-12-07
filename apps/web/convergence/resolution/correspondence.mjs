// Cross-origin correspondence (Foundation IV-B): A (primary), B (backup), C (optional).
//
// Candidates are computed, never stored: same size and the same folded name make a 'probable' correspondence;
// matching identity metadata (work, season, episode, release) with a different size is only 'possible' (a different
// encode). Name and size are not cryptographic proof: only a human decision confirms 'same_file' or 'same_release',
// and the decision binds both evidence digests. Reading or deciding requires authorization for both scopes, and a
// correspondence never reveals the other side to a caller who cannot see it. Nothing is copied or moved.
import { foldText } from '../recognition/aliases.mjs';
import { digestOf } from '../recognition/assertions.mjs';
import { budgetReservation, grantFor } from '../recognition/store.mjs';
import { currentEvidence, evidenceFence } from './registry.mjs';

export const origins = ['primary', 'backup', 'optional'];
export const correspondenceLimits = Object.freeze({ candidatesPerItem: 5, itemsPerCall: 2_000 });
const stem = name => foldText(String(name ?? '').replace(/\.[A-Za-z0-9]{2,4}$/, ''));

// a, b: [{ scopeKey, messageId, filename, sizeBytes, albumId?, meta?: { work, season, episode, release } }]
export function correspondenceCandidates(a, b) {
  if (a.length > correspondenceLimits.itemsPerCall || b.length > correspondenceLimits.itemsPerCall) return { error: 'too_many_items' };
  const bySize = new Map();
  const byIdentity = new Map();
  const identity = item => item.meta?.work && item.meta.episode !== undefined ? [item.meta.work, item.meta.season ?? null, item.meta.episode].join('|') : null;
  for (const item of b) {
    if (Number.isSafeInteger(item.sizeBytes)) (bySize.get(item.sizeBytes) ?? bySize.set(item.sizeBytes, []).get(item.sizeBytes)).push(item);
    const id = identity(item);
    if (id) (byIdentity.get(id) ?? byIdentity.set(id, []).get(id)).push(item);
  }
  const result = [];
  for (const item of a) {
    const found = new Map();
    for (const other of bySize.get(item.sizeBytes) ?? []) {
      const basis = ['size'];
      if (stem(other.filename) === stem(item.filename)) basis.push('name');
      if (item.albumId && other.albumId && item.albumId === other.albumId) basis.push('album');
      if (identity(item) && identity(item) === identity(other)) basis.push('identity');
      found.set(other.scopeKey + '#' + other.messageId, { b: { scopeKey: other.scopeKey, messageId: other.messageId },
        level: basis.includes('name') || basis.includes('identity') ? 'probable' : 'possible', basis });
    }
    for (const other of byIdentity.get(identity(item)) ?? []) {
      const id = other.scopeKey + '#' + other.messageId;
      if (!found.has(id)) found.set(id, { b: { scopeKey: other.scopeKey, messageId: other.messageId }, level: 'possible', basis: ['identity'] });
    }
    const ranked = [...found.values()].sort((x, y) => y.basis.length - x.basis.length || (x.b.messageId - y.b.messageId))
      .slice(0, correspondenceLimits.candidatesPerItem);
    if (ranked.length) result.push({ a: { scopeKey: item.scopeKey, messageId: item.messageId }, candidates: ranked, confirmed: false });
  }
  return { pairs: result };
}

// A human decision on one pair. Both occurrences must be current; both evidence digests are recorded.
export async function decideCorrespondence(db, { a, b, relation, state, clientKey, reason = null }, context) {
  const grantA = await grantFor(db, a?.scopeKey, context);
  const grantB = await grantFor(db, b?.scopeKey, context);
  if (!grantA || !grantB) return { error: 'denied' };
  if (!['same_file', 'same_release', 'different'].includes(relation) || !['confirmed', 'rejected'].includes(state) ||
      !Number.isSafeInteger(a.messageId) || !Number.isSafeInteger(b.messageId) || typeof clientKey !== 'string' || !/^cor:[\w-]{3,64}$/.test(clientKey) ||
      (a.scopeKey === b.scopeKey && a.messageId === b.messageId)) return { error: 'invalid_request' };
  const [ea, eb] = [await currentEvidence(db, a.scopeKey, a.messageId), await currentEvidence(db, b.scopeKey, b.messageId)];
  if (!ea || !eb) return { error: 'evidence_changed' };
  const at = context.now?.() ?? Date.now();
  const id = 'cor:' + await digestOf(['correspondence-1', context.principal, a.scopeKey, clientKey], 32);
  const existing = await db.prepare('SELECT * FROM occurrence_correspondence WHERE correspondence_id = ?').bind(id).first();
  const recheck = async result => (await grantFor(db, a.scopeKey, context)) === grantA && (await grantFor(db, b.scopeKey, context)) === grantB ? result : { error: 'denied' };
  if (existing) {
    const same = existing.b_scope === b.scopeKey && existing.b_message === b.messageId && existing.a_message === a.messageId && existing.relation === relation &&
      existing.state === state;
    if (existing.a_evidence !== ea.digest || existing.b_evidence !== eb.digest) return recheck({ error: 'evidence_changed' });
    return recheck(same && (JSON.parse(existing.basis).reason ?? null) === reason ? { outcome: 'applied', replay: true, correspondence: id } : { error: 'invalid_request' });
  }
  const basis = { sizeA: ea.row.size_bytes, sizeB: eb.row.size_bytes, sameName: stem(ea.row.filename) === stem(eb.row.filename), ...(reason && { reason }) };
  const fenceOf = (scopeKey, grant) => db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM review_grant g JOIN approved_scope s
    USING (scope_key) WHERE g.scope_key = ? AND g.grant_id = ? AND s.revoked_at IS NULL AND s.approved_by = ?)`).bind(scopeKey, grant, context.owner);
  try {
    await db.batch([...budgetReservation(db, 16, at, context.budget), fenceOf(a.scopeKey, grantA), fenceOf(b.scopeKey, grantB),
      evidenceFence(db, a.scopeKey, ea), evidenceFence(db, b.scopeKey, eb),
      db.prepare(`INSERT INTO occurrence_correspondence (correspondence_id, a_scope, a_message, a_evidence, b_scope, b_message, b_evidence, relation, basis, state,
        principal, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, a.scopeKey, a.messageId, ea.digest, b.scopeKey, b.messageId, eb.digest, relation,
        JSON.stringify(basis), state, context.principal, at)]);
  } catch (error) {
    if (/review_quota/.test(String(error?.message))) return recheck({ error: 'waiting_quota' });
    if (/lease_lost/.test(String(error?.message))) return { error: 'denied' };
    throw error;
  }
  return recheck({ outcome: 'applied', correspondence: id });
}

// Decisions about one occurrence whose other side the reader can see, on the current evidence of both sides. The
// latest decision per pair wins; earlier ones are history.
export async function correspondencesOf(db, { scopeKey, messageId }, context, visible) {
  const grant = await grantFor(db, scopeKey, context);
  if (!grant) return { error: 'denied' };
  const peers = new Map();
  const own = await currentEvidence(db, scopeKey, messageId);
  if (!own) return { error: 'evidence_changed' };
  const rows = (await db.prepare(`SELECT * FROM occurrence_correspondence WHERE (a_scope = ?1 AND a_message = ?2) OR (b_scope = ?1 AND b_message = ?2)
    ORDER BY at, correspondence_id`).bind(scopeKey, messageId).all()).results;
  const latest = new Map();
  for (const row of rows) {
    const mine = row.a_scope === scopeKey && row.a_message === messageId;
    const other = mine ? { scopeKey: row.b_scope, messageId: row.b_message, evidence: row.b_evidence } : { scopeKey: row.a_scope, messageId: row.a_message, evidence: row.a_evidence };
    if ((mine ? row.a_evidence : row.b_evidence) !== own.digest || !visible.has(other.scopeKey)) continue;
    const peerGrant = await grantFor(db, other.scopeKey, context);
    if (!peerGrant) continue;
    peers.set(other.scopeKey, peerGrant);
    const otherNow = await currentEvidence(db, other.scopeKey, other.messageId);
    if (otherNow?.digest !== other.evidence) continue;
    latest.set(other.scopeKey + '#' + other.messageId, { other: { scopeKey: other.scopeKey, messageId: other.messageId }, relation: row.relation, state: row.state,
      decided: row.at });
  }
  for (const [peer, pin] of peers) if (await grantFor(db, peer, context) !== pin) return { error: 'denied' };
  return (await grantFor(db, scopeKey, context)) === grant ? [...latest.values()] : { error: 'denied' };
}
