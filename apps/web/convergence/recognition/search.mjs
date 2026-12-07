// Title search over many authorized scopes (Foundation IV-B core). III-G projects at most eight scopes per request;
// this searches up to `searchLimits.scopes` scopes by the folded title the recognizer read, using the existing
// per-scope index recognition_input_title (scope_key, title_key): one ordered, bounded range read per scope in a
// single D1 batch, merged in memory (k-way, keyset cursor). Read cost is bounded by scopes x (page + 1) rows.
//
// Guarantees kept from III-G: every scope is authorized before reading and again before disclosing; only current,
// reconciled evidence is returned (a renamed file's old title never matches); the cursor is pinned to a fingerprint
// of every scope's published generation, annotation revision and the alias catalog revisions, so a correction or an
// alias change ends a search with 'changed' instead of mixing revisions. Prefix matching only: full-text (FTS5) and
// alias-expanded search are specified in docs/foundation-iv-b.md for the next step.
import { digestOf, evidenceDigest } from './assertions.mjs';
import { catalogRevisions } from './computed.mjs';
import { normalize } from './normalize.mjs';


export const searchLimits = Object.freeze({ scopes: 200, page: 50, queryLength: 120 });
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = text => { try { return JSON.parse(Buffer.from(String(text), 'base64url').toString()); } catch { return null; } };

export async function searchTitles(db, { scopes, query, cursor = null, limit = 20 }, context) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > searchLimits.scopes || new Set(scopes).size !== scopes.length ||
      typeof query !== 'string' || !query.trim() || query.length > searchLimits.queryLength) return { state: 'invalid_request' };
  const folded = normalize(query);
  if (!folded.ok || !folded.folded || folded.suspicious) return { state: 'invalid_request' };
  const prefix = folded.folded;
  const size = Math.max(1, Math.min(searchLimits.page, limit));
  if (!Number.isSafeInteger(limit) || limit < 1 || scopes.some(key => typeof key !== 'string' || !key || key.length > 240)) return { state: 'invalid_request' };
  async function readGrants() {
    if (typeof context?.principal !== 'string' || !context.principal.trim() || context.principal.length > 240 ||
        typeof context.owner !== 'string' || !context.owner || typeof context.authorized !== 'function') return null;
    try {
      for (const key of scopes) if (await context.authorized(context.principal, key) !== true) return null;
    } catch { return null; }
    const rows = (await db.prepare(`SELECT g.scope_key, g.grant_id FROM review_grant g JOIN approved_scope a USING(scope_key)
      WHERE a.approved_by=? AND a.revoked_at IS NULL AND g.scope_key IN (SELECT value FROM json_each(?)) ORDER BY g.scope_key`)
      .bind(context.owner, JSON.stringify(scopes)).all()).results;
    return rows.length === scopes.length ? new Map(rows.map(row => [row.scope_key, row.grant_id])) : null;
  }
  const grants = await readGrants();
  if (!grants) return { state: 'denied' };
  const fingerprint = async () => {
    const rows = (await db.prepare(`SELECT s.scope_key, s.published_run, s.published_seq, s.history_run, s.history_seq, s.available,
      coalesce(r.revision, 0) AS revision FROM scope s LEFT JOIN annotation_revision r USING (scope_key) WHERE s.scope_key IN (SELECT value FROM json_each(?))
      ORDER BY s.scope_key`).bind(JSON.stringify(scopes)).all()).results;
    return digestOf(['search-2', context.owner, context.principal, [...grants].sort(), size, prefix, rows.map(row => Object.values(row)), await catalogRevisions(db, context.sources ?? new Set())], 32);
  };
  const pinned = await fingerprint();
  let after = null;
  if (cursor !== null) {
    const state = decode(cursor);
    if (!state || state.fp !== pinned || !Array.isArray(state.after) || state.after.length !== 3 ||
        typeof state.after[0] !== 'string' || !grants.has(state.after[1]) || !Number.isSafeInteger(state.after[2])) return { state: 'changed' };
    after = state.after;
  }
  const states = (await db.prepare(`SELECT * FROM scope WHERE scope_key IN (SELECT value FROM json_each(?)) AND available = 1
    AND published_run = history_run AND published_seq = history_seq`).bind(JSON.stringify(scopes)).all()).results;
  const end = prefix + '￿';
  const reads = states.map(scope => db.prepare(`SELECT r.scope_key, r.message_id, r.title_key, r.evidence_digest, o.kind, o.filename, o.size_bytes, o.album_id,
      o.origin, o.channel_id, o.topic_id FROM recognition_input r JOIN occurrence o ON o.origin = ? AND o.channel_id = ? AND o.topic_id IS ?
      AND o.message_id = r.message_id AND o.removed_run IS NULL
    WHERE r.scope_key = ? AND r.title_key >= ? AND r.title_key < ? AND (? IS NULL OR (r.title_key, r.scope_key, r.message_id) > (?, ?, ?))
    ORDER BY r.title_key, r.message_id LIMIT ?`).bind(scope.origin, scope.channel_id, scope.topic_id, scope.scope_key, prefix, end,
      after ? 1 : null, after?.[0] ?? null, after?.[1] ?? null, after?.[2] ?? null, size + 1));
  const results = reads.length ? await db.batch(reads) : [];
  const merged = [];
  // A scope that filled its read may have more rows after its last one: rows beyond the smallest such boundary are
  // not yet comparable across scopes and wait for the next page (stale-evidence rows are dropped after the read).
  const order = (a, b) => (a.title_key < b.title_key ? -1 : a.title_key > b.title_key ? 1 : a.scope_key < b.scope_key ? -1 : a.scope_key > b.scope_key ? 1 :
    a.message_id - b.message_id);
  let boundary = null;
  for (const result of results) {
    if (result.results.length > size) {
      const tail = result.results.at(-1);
      if (!boundary || order(tail, boundary) < 0) boundary = tail;
    }
    for (const row of result.results) {
      const digest = await evidenceDigest({ origin: row.origin, channelId: row.channel_id, topicId: row.topic_id, messageId: row.message_id, kind: row.kind,
        filename: row.filename, sizeBytes: row.size_bytes, albumId: row.album_id });
      if (digest === row.evidence_digest) merged.push(row);
    }
  }
  merged.sort(order);
  const comparable = boundary ? merged.filter(row => order(row, boundary) <= 0) : merged;
  const page = comparable.slice(0, size);
  const changed = await fingerprint() !== pinned;
  const closing = await readGrants();
  if (!closing || [...grants].some(([key, grant]) => closing.get(key) !== grant)) return { state: 'denied' };
  if (changed) return { state: 'changed' };
  const last = comparable.length > size ? page.at(-1) : boundary;
  return { state: 'ok', items: page.map(row => ({ scopeKey: row.scope_key, messageId: row.message_id, title: row.title_key, filename: row.filename })),
    next: last ? encode({ fp: pinned, after: [last.title_key, last.scope_key, last.message_id] }) : null, scopesRead: reads.length };
}
