// Read path of the collection index: what one scope shows (its published run only), the coverage of each
// origin, and an authorized handler for a future route. It only reads; a binding that refuses writes is enough.
// Not wired to any route: a route needs its own review and the owner's provisioning of the database.
import { scopeKey, validScope } from './importer.mjs';
import { topicTitleForm } from './identity.mjs';

const pageSize = 100;
const link = (channel, topic, message) => 'https://t.me/c/' + channel + '/' + (topic === 1 ? '' : topic + '/') + message;

// The view token a reader pages with: the published run, and the number of its delta layers when there are any.
export const viewToken = (run, seq) => (seq ? run + '#' + seq : run);
const parseToken = token => {
  const at = typeof token === 'string' ? token.lastIndexOf('#') : -1;
  if (at < 0) return { run: token, seq: 0 };
  const seq = Number(token.slice(at + 1));
  return /^[1-9][0-9]*$/.test(token.slice(at + 1)) && Number.isSafeInteger(seq) && seq > 0 ? { run: token.slice(0, at), seq } : { run: null, seq: -1 };
};

// One page of a scope's published view, by item ID (keyset pagination). The view is the published run's snapshot
// plus its published delta layers up to `seq`, the newest layer's version of an item winning. Layers are
// immutable once published, so a page pinned to a token (`run`, as returned) always shows the same view, even if
// later layers were published since; only a different run answers `changed`. Items a layer brought in and no
// full traversal has confirmed yet are marked `recent`.
export async function scopePage(db, scope, { after = 0, run } = {}) {
  const key = scopeKey(scope);
  const state = await db.prepare('SELECT published_run, published_seq, history_run, history_seq, available, access_checked_at, synced_at FROM scope WHERE scope_key = ?')
    .bind(key).first();
  if (!state?.published_run) return { state: 'not_indexed' };
  if (!state.available) return { state: 'unavailable' };
  const pinned = run === undefined ? { run: state.published_run, seq: state.published_seq } : parseToken(run);
  if (pinned.run !== state.published_run || pinned.seq > state.published_seq || pinned.seq < 0) {
    return { state: 'changed', run: viewToken(state.published_run, state.published_seq) };
  }
  const seq = pinned.seq;
  const meta = await db.prepare('SELECT completed_at, coverage, expected_count FROM import_run WHERE run_key = ? AND scope_key = ?').bind(state.published_run, key).first();
  if (!meta) return { state: 'changed' };
  const layers = seq ? await db.prepare(`SELECT count(*) AS layers, coalesce(sum(added), 0) AS added, max(range_through) AS through,
      max(completed_at) AS observed FROM delta_layer WHERE run_key = ? AND status = 'published' AND seq <= ?`).bind(state.published_run, seq).first() :
    { layers: 0, added: 0, through: null, observed: null };
  if (layers.layers !== seq) return { state: 'changed' };
  // Limit each ordered source before merging keys. Resolve the winning immutable layer
  // once per returned key, including revisions to items already present in the full run.
  const rows = seq ? await db.prepare(`WITH RECURSIVE
    layer_keys(item_id, ordinal) AS (
      SELECT ?2, 0 UNION ALL
      SELECT (SELECT d.item_id FROM delta_item d INDEXED BY delta_item_order
        CROSS JOIN delta_layer l ON l.delta_id=d.delta_id
        WHERE d.run_key=?1 AND d.item_id>layer_keys.item_id AND d.item_id<=?5 AND d.layer_seq<=?3 AND l.status='published'
        ORDER BY d.item_id LIMIT 1), ordinal+1 FROM layer_keys WHERE ordinal<?4 AND item_id IS NOT NULL
    ), candidates AS MATERIALIZED (
      SELECT item_id FROM (SELECT item_id FROM snapshot_item WHERE run_key=?1 AND item_id>?2 ORDER BY item_id LIMIT ?4)
      UNION
      SELECT item_id FROM layer_keys WHERE ordinal>0 AND item_id IS NOT NULL
      ORDER BY item_id LIMIT ?4
    ), versions AS MATERIALIZED (
      SELECT c.item_id, (SELECT d.delta_id FROM delta_item d INDEXED BY delta_item_order
        CROSS JOIN delta_layer l ON l.delta_id=d.delta_id
        WHERE d.run_key=?1 AND d.item_id=c.item_id AND l.status='published' AND d.layer_seq<=?3
        ORDER BY d.layer_seq DESC LIMIT 1) AS winner FROM candidates c
    )
    SELECT v.item_id,i.title,
      CASE WHEN v.winner IS NULL THEN i.kind ELSE d.kind END AS kind,
      CASE WHEN v.winner IS NULL THEN i.filename ELSE d.filename END AS filename,
      CASE WHEN v.winner IS NULL THEN i.size_bytes ELSE d.size_bytes END AS size_bytes,
      CASE WHEN v.winner IS NULL THEN i.album_id ELSE d.album_id END AS album_id,
      CASE WHEN v.winner IS NULL THEN i.reply_to_id ELSE d.reply_to_id END AS reply_to_id,
      i.item_id IS NULL AS recent FROM versions v
      LEFT JOIN snapshot_item i ON i.run_key=?1 AND i.item_id=v.item_id
      LEFT JOIN delta_item d ON d.delta_id=v.winner AND d.item_id=v.item_id ORDER BY v.item_id`).bind(state.published_run, after, seq, pageSize + 1, layers.through).all() :
    await db.prepare(`SELECT item_id, title, kind, filename, size_bytes, album_id, reply_to_id, 0 AS recent FROM snapshot_item
      WHERE run_key = ? AND item_id > ? ORDER BY item_id LIMIT ?`).bind(state.published_run, after, pageSize + 1).all();
  // A concurrent full publication may already have made the original snapshot eligible
  // for retention. Reject that read before handing out its records or next cursor.
  const latest = await db.prepare('SELECT published_run,published_seq,available,history_run,history_seq FROM scope WHERE scope_key=?').bind(key).first();
  if (!latest?.available) return { state: 'unavailable' };
  if (!meta || latest.published_run !== pinned.run) return { state: 'changed', run: viewToken(latest.published_run,latest.published_seq) };
  const items = rows.results.slice(0, pageSize).map(row => scope.kind === 'directory' ?
    { topicId: row.item_id, title: row.title, link: 'https://t.me/c/' + scope.channelId + '/' + row.item_id } :
    { messageId: row.item_id, kind: row.kind, filename: row.filename, sizeBytes: row.size_bytes,
      ...(row.album_id && { albumId: row.album_id }), ...(row.recent && { recent: true }), link: link(scope.channelId, scope.topicId, row.item_id) });
  return { state: 'ok', run: viewToken(state.published_run, seq), completedAt: meta.completed_at, coverage: meta.coverage,
    count: meta.expected_count + layers.added,
    // Incremental observations since the full traversal: never a claim of complete coverage.
    ...(seq && { incremental: { layers: layers.layers, added: layers.added, observedAt: layers.observed, latest: seq === latest.published_seq } }),
    historyCurrent: latest.history_run === pinned.run && latest.history_seq === seq, items,
    next: rows.results.length > pageSize ? rows.results[pageSize - 1].item_id : null };
}

// Synchronization state of one scope for the owner (Operations Center) and the Cloud: what the index shows,
// how fresh it is, and what is pending. Counts and times only; no titles or filenames. `fullAt` is the last
// complete traversal (the only evidence of what is no longer there); `syncedAt` is the last delta published.
export async function syncState(db, scope, { now = Date.now() } = {}) {
  const key = scopeKey(scope);
  const state = await db.prepare(`SELECT s.*, r.completed_at, r.coverage, r.expected_count, r.finished_at, r.reconciled_at
    FROM scope s LEFT JOIN import_run r ON r.run_key = s.published_run WHERE s.scope_key = ?`).bind(key).first();
  const approval = await db.prepare('SELECT revoked_at, paused_at FROM approved_scope WHERE scope_key = ?').bind(key).first();
  const jobs = await db.prepare(`SELECT kind, state, reason, next_run_at FROM ingestion_job WHERE scope_key = ?
    AND state NOT IN ('completed', 'cancelled') ORDER BY next_run_at`).bind(key).all();
  const layers = state?.published_run ? await db.prepare(`SELECT count(*) AS layers, coalesce(sum(added), 0) AS added FROM delta_layer
    WHERE run_key = ? AND status = 'published'`).bind(state.published_run).first() : { layers: 0, added: 0 };
  const pending = jobs.results;
  const waiting = pending.find(job => job.state.startsWith('waiting_') || job.state === 'interrupted' || job.state === 'paused');
  const content = !state?.published_run ? 'not_indexed' : !state.available ? 'unavailable' :
    state.history_run !== state.published_run || state.history_seq < state.published_seq ? 'reconciling' :
      pending.some(job => job.kind === 'full') ? 'reconciliation_pending' : layers.layers ? 'confirmed_with_recent' : 'confirmed';
  // Directories are always read in full (Telegram orders topics by activity, not by ID): their state shows the
  // title forms of the published topics (#166) and, through `retitled` history, renames by topic ID.
  const topics = scope.kind === 'directory' && state?.published_run ? (await db.prepare('SELECT title FROM snapshot_item WHERE run_key = ?')
    .bind(state.published_run).all()).results.reduce((forms, row) => {
      const form = topicTitleForm(row.title);
      forms[form] = (forms[form] ?? 0) + 1;
      return forms;
    }, {}) : undefined;
  return { scope, approved: Boolean(approval && approval.revoked_at === null), paused: Boolean(approval?.paused_at),
    ...(topics && { topics }),
    content,
    coverage: state?.coverage ?? 'not_queried',
    fullAt: state?.completed_at ?? null, fullPublishedAt: state?.finished_at ?? null, reconciledAt: state?.reconciled_at ?? null,
    syncedAt: state?.synced_at ?? null,
    count: state?.published_run ? state.expected_count + layers.added : 0, recent: layers.added, layers: layers.layers,
    stale: Boolean(state?.completed_at && now - state.completed_at > 7 * 24 * 3_600_000),
    pending: pending.map(job => ({ kind: job.kind, state: job.state, ...(job.reason && { reason: job.reason }) })),
    waiting: state?.delta_gap ? { state: 'waiting_evidence', reason: 'delta_gap' } : waiting ? { state: waiting.state, reason: waiting.reason ?? null } : null,
    nextRunAt: pending[0]?.next_run_at ?? null };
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
