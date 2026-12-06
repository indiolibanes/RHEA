// Foundation III importer: copies the confirmed, completed inventory evidence of one scope into the collection
// index, resumably, and publishes it only after the whole traversal was staged and verified.
//
// Inputs are injected, so the importer runs wherever the evidence is reachable and can be tested in isolation:
//   evidence(operationId, { page, watermark })  the reader's internal `maintenance.evidence` (format v2)
//   access(scope)                                live membership check of the scope (`forumaccess`); true or false
//   db                                           a D1 binding (or the local emulator)
// Nothing here is exposed over HTTP or MCP.
import { createHash, randomUUID } from 'node:crypto';

export const evidenceFormat = 'rhea-inventory-evidence-v2';
export const origins = ['primary', 'backup', 'optional'];
const rowsPerStatement = 11; // 9 bound columns per snapshot row: 99 parameters.
const reconcileChunk = 400;

export const scopeKey = ({ kind, origin, channelId, topicId }) =>
  kind + ':' + origin + ':' + channelId + (kind === 'publications' ? ':' + topicId : '');

export function validScope(scope) {
  return scope && ['directory', 'publications'].includes(scope.kind) && origins.includes(scope.origin) &&
    typeof scope.channelId === 'string' && /^[1-9][0-9]{0,18}$/.test(scope.channelId) &&
    (scope.kind === 'directory' ? scope.topicId === undefined : Number.isSafeInteger(scope.topicId) && scope.topicId > 0);
}

const sameWatermark = (a, b) => a && b && a.runId === b.runId && a.generation === b.generation && a.head === b.head;

// One evidence page, checked against the scope and watermark it must belong to. Returns a reason when it does not.
function pageProblem(reply, scope, watermark, page) {
  if (!reply || reply.format !== evidenceFormat) return 'format';
  const s = reply.scope;
  const kind = scope.kind;
  if (!s || s.origin !== scope.origin || s.channelId !== scope.channelId || s.kind !== kind ||
      (kind === 'publications' ? s.topicId !== scope.topicId : s.topicId !== undefined)) return 'scope';
  if (!['verified', 'empty'].includes(reply.coverage)) return 'coverage';
  if (watermark && !sameWatermark(reply.watermark, watermark)) return 'watermark';
  const w = reply.watermark;
  if (!w || typeof w.runId !== 'string' || !Number.isSafeInteger(w.generation) || typeof w.head !== 'string' && w.head !== null) return 'watermark';
  if (reply.page !== page || !Number.isSafeInteger(reply.pages) || reply.pages < 0 || (reply.pages && page >= reply.pages)) return 'page';
  if (!Array.isArray(reply.occurrences)) return 'occurrences';
  for (const row of reply.occurrences) {
    if (row.origin !== scope.origin || row.channelId !== scope.channelId) return 'occurrence_scope';
    if (kind === 'publications' ? row.topicId !== scope.topicId || !(row.messageId > 0) : !(row.topicId > 0)) return 'occurrence_scope';
  }
  return null;
}

const digest = occurrences => createHash('sha256').update(JSON.stringify(occurrences)).digest('hex');
const itemOf = (scope, row) => scope.kind === 'publications' ?
  [row.messageId, null, row.kind ?? null, row.filename ?? null, row.sizeBytes ?? null, row.albumId ?? null, row.replyToId ?? null] :
  [row.topicId, row.title ?? null, null, null, null, null, null];

export function collectionImporter({ db, evidence, access, now = Date.now, writer = randomUUID(), leaseMs = 120_000,
  maxPagesPerCall = Infinity, log = () => {} } = {}) {
  const event = (key, run, outcome, detail) => db.prepare(
    'INSERT INTO import_event (scope_key, run_key, outcome, at, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(key, run ?? null, outcome, now(), detail ?? null);
  const note = async (key, run, outcome, detail) => {
    await event(key, run, outcome, detail).run();
    // Logs carry the scope key, outcome and reason only: no titles, filenames, cursors or credentials.
    log({ scope: key, outcome, ...(detail && { detail }) });
  };

  async function lease(key) {
    const result = await db.prepare(
      'UPDATE scope SET writer = ?, writer_until = ? WHERE scope_key = ? AND (writer IS NULL OR writer = ? OR writer_until < ?)')
      .bind(writer, now() + leaseMs, key, writer, now()).run();
    return result.meta.changes === 1;
  }
  const release = key => db.prepare('UPDATE scope SET writer = NULL, writer_until = NULL WHERE scope_key = ? AND writer = ?')
    .bind(key, writer).run();

  async function abandon(key, runKey, status, reason) {
    if (runKey) {
      await db.prepare("UPDATE import_run SET status = ?, finished_at = ? WHERE run_key = ? AND status IN ('staging', 'verified')")
        .bind(status, now(), runKey).run();
    }
    await note(key, runKey, status, reason);
    return { outcome: status, runKey, reason };
  }

  async function checkAccess(key, scope, runKey) {
    let allowed = false;
    try {
      allowed = await access(scope) === true;
    } catch {
      allowed = false;
    }
    const current = await db.prepare('SELECT available FROM scope WHERE scope_key = ?').bind(key).first('available');
    if (!allowed) {
      // Access loss makes the scope unavailable to readers; it changes nothing in its history.
      await db.batch([
        db.prepare('UPDATE scope SET available = 0, access_checked_at = ? WHERE scope_key = ?').bind(now(), key),
        ...(current === 1 ? [event(key, runKey, 'unavailable')] : []),
      ]);
      return false;
    }
    await db.batch([
      db.prepare('UPDATE scope SET available = 1, access_checked_at = ? WHERE scope_key = ?').bind(now(), key),
      ...(current === 0 ? [event(key, runKey, 'available')] : []),
    ]);
    return true;
  }

  // Stages one page under the run: its digest, its rows, and the run's cursor, in one transaction. A page that
  // was already staged with the same content is a replay and changes nothing.
  async function stage(runKey, scope, reply, expected) {
    const occurrences = reply.occurrences;
    const pageDigest = digest(occurrences);
    const existing = await db.prepare('SELECT digest FROM staged_page WHERE run_key = ? AND page = ?').bind(runKey, reply.page).first();
    if (existing) return existing.digest === pageDigest ? 'replayed' : 'digest';
    const statements = [
      db.prepare('INSERT INTO staged_page (run_key, page, rows, digest) VALUES (?, ?, ?, ?)')
        .bind(runKey, reply.page, occurrences.length, pageDigest),
    ];
    for (let index = 0; index < occurrences.length; index += rowsPerStatement) {
      const chunk = occurrences.slice(index, index + rowsPerStatement);
      statements.push(db.prepare('INSERT INTO snapshot_item (run_key, item_id, page, title, kind, filename, size_bytes, album_id, reply_to_id) VALUES ' +
        chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ') + ' ON CONFLICT (run_key, item_id) DO NOTHING')
        .bind(...chunk.flatMap(row => { const [id, ...rest] = itemOf(scope, row); return [runKey, id, reply.page, ...rest]; })));
    }
    // The cursor advances only from the page before: pages are staged in order, once.
    statements.push(db.prepare('UPDATE import_run SET pages_staged = pages_staged + 1, rows_staged = (SELECT count(*) FROM snapshot_item WHERE run_key = ?) WHERE run_key = ? AND pages_staged = ?')
      .bind(runKey, runKey, expected));
    const results = await db.batch(statements);
    return results.at(-1).meta.changes === 1 ? 'staged' : 'order';
  }

  // Imports (or resumes) the confirmed evidence of one inventory operation into its scope. Returns the outcome:
  // published, replayed (already published), in_progress (page budget reached; call again), competing,
  // denied, stale, failed, or unavailable (no completed evidence).
  async function importScope({ operationId, scope }) {
    if (!validScope(scope)) throw new TypeError('Invalid scope.');
    const key = scopeKey(scope);
    await db.prepare('INSERT INTO scope (scope_key, kind, origin, channel_id, topic_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (scope_key) DO NOTHING')
      .bind(key, scope.kind, scope.origin, scope.channelId, scope.topicId ?? null).run();
    if (!await lease(key)) {
      await note(key, null, 'competing');
      return { outcome: 'competing' };
    }
    try {
      return await importLeased(key, scope, operationId);
    } finally {
      await release(key);
    }
  }

  async function importLeased(key, scope, operationId) {
    const staging = await db.prepare("SELECT run_key FROM import_run WHERE scope_key = ? AND status = 'staging'").bind(key).first('run_key');
    if (!await checkAccess(key, scope, staging)) return abandon(key, staging, 'denied', 'access');
    let first;
    try {
      first = await evidence(operationId);
    } catch {
      first = null;
    }
    if (!first || first.stale) return abandon(key, staging, 'stale', 'no_evidence');
    const problem = pageProblem(first, scope, null, 0);
    if (problem) return abandon(key, staging, 'failed', problem);
    const watermark = first.watermark;
    const runKey = [key, watermark.runId, watermark.generation, watermark.head ?? ''].join('|');
    const current = await db.prepare('SELECT published_run FROM scope WHERE scope_key = ?').bind(key).first('published_run');
    if (current === runKey) {
      await note(key, runKey, 'replayed', 'published');
      return { outcome: 'replayed', runKey };
    }
    // Another watermark was being staged: it is no longer the confirmed evidence.
    if (staging && staging !== runKey) await abandon(key, staging, 'superseded', 'newer_watermark');
    let run = await db.prepare('SELECT * FROM import_run WHERE run_key = ?').bind(runKey).first();
    if (!run) {
      await db.batch([
        db.prepare(`INSERT INTO import_run (run_key, scope_key, evidence_run, generation, head, completed_at, coverage,
          expected_pages, expected_count, base_run, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?)`)
          .bind(runKey, key, watermark.runId, watermark.generation, watermark.head ?? '', watermark.completedAt ?? 0,
            first.coverage, first.pages, first.count, current ?? null, now()),
        event(key, runKey, 'started'),
      ]);
      run = await db.prepare('SELECT * FROM import_run WHERE run_key = ?').bind(runKey).first();
    } else if (run.status !== 'staging' && run.status !== 'verified') {
      if (run.status === 'published') {
        // Published earlier and superseded since: the evidence went back to an older run. Not imported again.
        return abandon(key, null, 'stale', 'older_watermark');
      }
      // A run abandoned earlier (denied, failed) with the same watermark resumes from its staged pages.
      await db.batch([
        db.prepare("UPDATE import_run SET status = 'staging', finished_at = NULL, base_run = ? WHERE run_key = ?").bind(current ?? null, runKey),
        event(key, runKey, 'resumed'),
      ]);
      run = await db.prepare('SELECT * FROM import_run WHERE run_key = ?').bind(runKey).first();
    } else {
      await note(key, runKey, 'resumed', 'page ' + run.pages_staged);
    }
    if (run.base_run !== (current ?? null)) {
      // Something was published since this run started: its base is no longer the published view.
      await db.prepare('UPDATE import_run SET base_run = ? WHERE run_key = ?').bind(current ?? null, runKey).run();
    }
    let staged = run.pages_staged;
    let calls = 0;
    while (staged < run.expected_pages) {
      if (calls++ >= maxPagesPerCall) return { outcome: 'in_progress', runKey, pages: staged };
      // The lease is renewed page by page; if another writer took the scope after it expired, stop.
      if (!await lease(key)) return abandon(key, null, 'competing', 'lease_lost');
      let reply;
      try {
        reply = staged === 0 ? first : await evidence(operationId, { page: staged, watermark });
      } catch {
        reply = null;
      }
      if (!reply || reply.stale) return abandon(key, runKey, 'stale', reply?.stale ? 'watermark' : 'no_evidence');
      const problem = pageProblem(reply, scope, watermark, staged);
      if (problem) return abandon(key, runKey, 'failed', problem);
      if (reply.pages !== run.expected_pages || reply.count !== run.expected_count) return abandon(key, runKey, 'failed', 'shape');
      const result = await stage(runKey, scope, reply, staged);
      if (result === 'digest') return abandon(key, runKey, 'failed', 'digest');
      if (result === 'order') return abandon(key, runKey, 'failed', 'order');
      if (result === 'replayed') await note(key, runKey, 'replayed', 'page ' + staged);
      staged++;
    }
    // Verification of the whole traversal: every page once, and every occurrence the evidence counted.
    const counted = await db.prepare('SELECT pages_staged, (SELECT count(*) FROM snapshot_item WHERE run_key = ?) AS rows FROM import_run WHERE run_key = ?')
      .bind(runKey, runKey).first();
    if (counted.pages_staged !== run.expected_pages || counted.rows !== run.expected_count) return abandon(key, runKey, 'failed', 'count');
    // Access is checked again before anything becomes visible.
    if (!await checkAccess(key, scope, runKey)) return abandon(key, runKey, 'denied', 'access');
    const base = (await db.prepare('SELECT base_run FROM import_run WHERE run_key = ?').bind(runKey).first('base_run'));
    // Publication: one compare-and-swap on the published pointer. The previous run stays readable until this
    // succeeds; if the pointer moved, nothing changes and the run is stale.
    const results = await db.batch([
      db.prepare('UPDATE scope SET published_run = ? WHERE scope_key = ? AND published_run IS ? AND writer = ?')
        .bind(runKey, key, base, writer),
      db.prepare("UPDATE import_run SET status = 'published', finished_at = ?, reconcile_phase = 'upsert', reconcile_cursor = 0 WHERE run_key = ? AND EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ?)")
        .bind(now(), runKey, key, runKey),
      db.prepare("UPDATE import_run SET status = 'superseded' WHERE run_key IS ? AND EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ?)")
        .bind(base, key, runKey),
    ]);
    if (results[0].meta.changes !== 1) return abandon(key, runKey, 'stale', 'published_moved');
    await note(key, runKey, 'published');
    await reconcile(key, runKey);
    return { outcome: 'published', runKey, pages: run.expected_pages, rows: run.expected_count };
  }

  // Brings the permanent registry in line with a published run, in bounded, resumable steps: first and last
  // observations, reappearance, retitles, then tombstones for items of this scope absent from the run. Safe to
  // repeat; a run that is no longer published is not reconciled (the newer one is).
  async function reconcile(key, runKey, { maxSteps = Infinity } = {}) {
    let steps = 0;
    for (;;) {
      const run = await db.prepare('SELECT r.*, s.kind, s.origin, s.channel_id, s.topic_id, s.published_run FROM import_run r JOIN scope s USING (scope_key) WHERE r.run_key = ?')
        .bind(runKey).first();
      if (!run || run.published_run !== runKey || run.reconcile_phase === 'done' || !run.reconcile_phase) return run?.reconcile_phase ?? null;
      if (steps++ >= maxSteps) return run.reconcile_phase;
      const at = now();
      const directory = run.kind === 'directory';
      const table = directory ? 'directory_topic' : 'occurrence';
      const idColumn = directory ? 'topic_id' : 'message_id';
      const match = directory ? 'r.origin = ? AND r.channel_id = ? AND r.topic_id = i.item_id' :
        'r.origin = ? AND r.channel_id = ? AND r.topic_id = ? AND r.message_id = i.item_id';
      const matchParams = directory ? [run.origin, run.channel_id] : [run.origin, run.channel_id, run.topic_id];
      if (run.reconcile_phase === 'upsert') {
        const chunk = await db.prepare('SELECT max(item_id) AS last, count(*) AS n FROM (SELECT item_id FROM snapshot_item WHERE run_key = ? AND item_id > ? ORDER BY item_id LIMIT ?)')
          .bind(runKey, run.reconcile_cursor, reconcileChunk).first();
        if (!chunk.n) {
          await db.prepare("UPDATE import_run SET reconcile_phase = 'tombstone' WHERE run_key = ?").bind(runKey).run();
          continue;
        }
        const range = [runKey, run.reconcile_cursor, chunk.last];
        const history = (eventName, condition, detail = 'NULL') => db.prepare(`INSERT OR IGNORE INTO item_history (scope_key, item_id, run_key, event, observed_at, detail)
          SELECT ?, i.item_id, ?, '${eventName}', ?, ${detail} FROM snapshot_item i LEFT JOIN ${table} r ON ${match}
          WHERE i.run_key = ? AND i.item_id > ? AND i.item_id <= ? AND ${condition}`)
          .bind(key, runKey, at, ...matchParams, ...range);
        const upsert = directory ?
          db.prepare(`INSERT INTO directory_topic (origin, channel_id, topic_id, scope_key, title, first_run, first_seen_at, last_run, last_seen_at)
            SELECT ?, ?, item_id, ?, title, ?, ?, ?, ? FROM snapshot_item WHERE run_key = ? AND item_id > ? AND item_id <= ? ORDER BY item_id
            ON CONFLICT (origin, channel_id, topic_id) DO UPDATE SET title = excluded.title, last_run = excluded.last_run,
              last_seen_at = excluded.last_seen_at, removed_run = NULL, removed_at = NULL`)
            .bind(run.origin, run.channel_id, key, runKey, at, runKey, at, ...range) :
          db.prepare(`INSERT INTO occurrence (origin, channel_id, topic_id, message_id, scope_key, kind, filename, size_bytes, album_id, reply_to_id,
              first_run, first_seen_at, last_run, last_seen_at)
            SELECT ?, ?, ?, item_id, ?, kind, filename, size_bytes, album_id, reply_to_id, ?, ?, ?, ? FROM snapshot_item
            WHERE run_key = ? AND item_id > ? AND item_id <= ? ORDER BY item_id
            ON CONFLICT (origin, channel_id, topic_id, message_id) DO UPDATE SET kind = excluded.kind, filename = excluded.filename,
              size_bytes = excluded.size_bytes, album_id = excluded.album_id, reply_to_id = excluded.reply_to_id,
              last_run = excluded.last_run, last_seen_at = excluded.last_seen_at, removed_run = NULL, removed_at = NULL`)
            .bind(run.origin, run.channel_id, run.topic_id, key, runKey, at, runKey, at, ...range);
        await db.batch([
          history('appeared', 'r.' + idColumn + ' IS NULL'),
          history('reappeared', 'r.removed_run IS NOT NULL'),
          ...(directory ? [history('retitled', 'r.topic_id IS NOT NULL AND r.removed_run IS NULL AND r.title IS NOT i.title', 'r.title')] : []),
          upsert,
          db.prepare('UPDATE import_run SET reconcile_cursor = ? WHERE run_key = ? AND reconcile_cursor = ?').bind(chunk.last, runKey, run.reconcile_cursor),
        ]);
        continue;
      }
      // Tombstones: items of this scope observed before and absent from this complete traversal.
      const absent = `SELECT ${idColumn} FROM ${table} WHERE scope_key = ? AND last_run <> ? AND removed_run IS NULL ORDER BY ${idColumn} LIMIT ${reconcileChunk}`;
      const pending = await db.prepare(`SELECT count(*) AS n FROM (${absent})`).bind(key, runKey).first('n');
      if (!pending) {
        await db.batch([
          db.prepare("UPDATE import_run SET reconcile_phase = 'done', reconciled_at = ? WHERE run_key = ?").bind(at, runKey),
          db.prepare('UPDATE scope SET history_run = ? WHERE scope_key = ? AND published_run = ?').bind(runKey, key, runKey),
          event(key, runKey, 'reconciled'),
        ]);
        continue;
      }
      await db.batch([
        db.prepare(`INSERT OR IGNORE INTO item_history (scope_key, item_id, run_key, event, observed_at)
          SELECT ?, ${idColumn}, ?, 'removed', ? FROM (${absent})`).bind(key, runKey, at, key, runKey),
        db.prepare(`UPDATE ${table} SET removed_run = ?, removed_at = ? WHERE scope_key = ? AND ${idColumn} IN (${absent})`)
          .bind(runKey, at, key, key, runKey),
      ]);
    }
  }

  // Retention of staged snapshots: runs that are neither published nor still staging, and the previous
  // published run once its successor is reconciled, lose their snapshot rows in bounded steps. Runs, pages,
  // outcomes, the registry and history are kept.
  async function pruneSnapshots({ olderThan = now(), limit = 2000 } = {}) {
    const runs = await db.prepare(`SELECT r.run_key FROM import_run r JOIN scope s USING (scope_key)
      WHERE r.status IN ('superseded', 'stale', 'denied', 'failed') AND coalesce(r.finished_at, r.started_at) <= ?
        AND (s.history_run IS s.published_run) AND r.run_key IS NOT s.published_run
        AND EXISTS (SELECT 1 FROM snapshot_item i WHERE i.run_key = r.run_key) LIMIT 20`).bind(olderThan).all();
    let removed = 0;
    for (const { run_key: runKey } of runs.results) {
      const result = await db.prepare('DELETE FROM snapshot_item WHERE run_key = ? AND item_id IN (SELECT item_id FROM snapshot_item WHERE run_key = ? LIMIT ?)')
        .bind(runKey, runKey, limit - removed).run();
      removed += result.meta.changes;
      if (removed >= limit) break;
    }
    return { removed };
  }

  return { importScope, reconcile, pruneSnapshots };
}
