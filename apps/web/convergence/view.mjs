// Read path of the collection index: what one scope shows (its published run only), the coverage of each
// origin, and an authorized handler for a future route. It only reads; a binding that refuses writes is enough.
// Not wired to any route: a route needs its own review and the owner's provisioning of the database.
import { scopeKey, validScope } from './importer.mjs';

const pageSize = 100;
const link = (channel, topic, message) => 'https://t.me/c/' + channel + '/' + (topic === 1 ? '' : topic + '/') + message;

// One page of a scope's published items, by item ID (keyset pagination: stable while the run is published).
// `run` pins the page to the published run the caller started from: a different one answers `changed`.
export async function scopePage(db, scope, { after = 0, run } = {}) {
  const key = scopeKey(scope);
  const state = await db.prepare('SELECT published_run, history_run, available, access_checked_at FROM scope WHERE scope_key = ?').bind(key).first();
  if (!state?.published_run) return { state: 'not_indexed' };
  if (!state.available) return { state: 'unavailable' };
  if (run && run !== state.published_run) return { state: 'changed', run: state.published_run };
  const meta = await db.prepare('SELECT completed_at, coverage, expected_count FROM import_run WHERE run_key = ?').bind(state.published_run).first();
  const rows = await db.prepare(`SELECT item_id, title, kind, filename, size_bytes, album_id, reply_to_id FROM snapshot_item
    WHERE run_key = ? AND item_id > ? ORDER BY item_id LIMIT ?`).bind(state.published_run, after, pageSize + 1).all();
  const items = rows.results.slice(0, pageSize).map(row => scope.kind === 'directory' ?
    { topicId: row.item_id, title: row.title, link: 'https://t.me/c/' + scope.channelId + '/' + row.item_id } :
    { messageId: row.item_id, kind: row.kind, filename: row.filename, sizeBytes: row.size_bytes,
      ...(row.album_id && { albumId: row.album_id }), link: link(scope.channelId, scope.topicId, row.item_id) });
  return { state: 'ok', run: state.published_run, completedAt: meta.completed_at, coverage: meta.coverage, count: meta.expected_count,
    historyCurrent: state.history_run === state.published_run, items,
    next: rows.results.length > pageSize ? rows.results[pageSize - 1].item_id : null };
}

// Coverage by origin. A complete directory proves that topics were discovered; an origin's publications are
// complete only when every topic its published directory shows has a published traversal of its own. Only the
// primary origin is required; backup is reported separately and never stands in for primary; optional is shown
// but never required.
export async function coverage(db) {
  const rows = await db.prepare(`SELECT d.origin, d.channel_id,
      (SELECT published_run FROM scope WHERE scope_key = 'directory:' || d.origin || ':' || d.channel_id) AS directory_run,
      count(*) AS topics,
      sum(CASE WHEN p.published_run IS NOT NULL AND p.available = 1 THEN 1 ELSE 0 END) AS covered
    FROM snapshot_item i
    JOIN scope d ON d.kind = 'directory' AND d.published_run = i.run_key
    LEFT JOIN scope p ON p.scope_key = 'publications:' || d.origin || ':' || d.channel_id || ':' || i.item_id
    GROUP BY d.origin, d.channel_id`).all();
  const byOrigin = Object.fromEntries(['primary', 'backup', 'optional'].map(origin => [origin, { required: origin === 'primary', channels: [] }]));
  for (const row of rows.results) {
    byOrigin[row.origin].channels.push({ channelId: row.channel_id, topics: row.topics, covered: row.covered,
      complete: row.covered === row.topics });
  }
  for (const value of Object.values(byOrigin)) {
    value.directoryIndexed = value.channels.length > 0;
    value.complete = value.directoryIndexed && value.channels.every(channel => channel.complete);
  }
  return { required: byOrigin.primary.complete, origins: byOrigin };
}

// Handler for an authorized view: the configured owner only, and only while the scope is readable for that
// owner now (`access`, the live membership check). Losing access hides the scope; its history is unchanged.
export async function viewRequest(options) {
  return { ...await authorizedPage(options), headers: { 'Cache-Control': 'private, no-store' } };
}

async function authorizedPage({ db, actor, owner, access, query }) {
  if (typeof actor !== 'string' || !actor || actor !== owner) return { status: 403, body: { error: 'not_allowed' } };
  const scope = query?.scope;
  if (!validScope(scope)) return { status: 400, body: { error: 'invalid_request' } };
  let allowed = false;
  try {
    allowed = await access(scope) === true;
  } catch {
    allowed = false;
  }
  const approval = allowed && await db.prepare('SELECT 1 AS ok FROM approved_scope WHERE scope_key = ? AND approved_by = ? AND revoked_at IS NULL').bind(scopeKey(scope), owner).first('ok');
  if (!approval) return { status: 403, body: { error: 'not_allowed' } };
  const after = Number(query.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return { status: 400, body: { error: 'invalid_request' } };
  const page = await scopePage(db, scope, { after, run: query.run });
  const status = { ok: 200, not_indexed: 404, unavailable: 403, changed: 409 }[page.state];
  return { status, body: page };
}
