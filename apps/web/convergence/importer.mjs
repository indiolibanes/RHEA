// Foundation III importer: copies the confirmed, completed inventory evidence of one scope into the collection
// index, resumably, and publishes it only after the whole traversal was staged and verified.
//
// Inputs are injected, so the importer runs wherever the evidence is reachable and can be tested in isolation:
//   evidence(operationId, { page, watermark })  the reader's internal `maintenance.evidence` (format v2)
//   access(scope)                                live membership check of the scope (`forumaccess`); true or false
//   db                                           a D1 binding (or the local emulator)
// Nothing here is exposed over HTTP or MCP.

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

// Web Crypto, so the importer runs unchanged in a Worker and in Node.
const digest = async occurrences => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(occurrences))))]
  .map(value => value.toString(16).padStart(2, '0')).join('');
const itemOf = (scope, row) => scope.kind === 'publications' ?
  [row.messageId, null, row.kind ?? null, row.filename ?? null, row.sizeBytes ?? null, row.albumId ?? null, row.replyToId ?? null] :
  [row.topicId, row.title ?? null, null, null, null, null, null];

// Thrown when a mutation finds that this importer no longer holds the scope's lease (another writer took it).
export class LeaseLost extends Error {}
// Errors with `transient: true` (network, timeout, a busy gateway) leave every state as it is: the job waits.
export const transient = error => Boolean(error?.transient);
const leaseLost = error => error instanceof LeaseLost || /lease_lost/.test(String(error?.message ?? error));

export function collectionImporter({ db, evidence, access, now = Date.now, writer = crypto.randomUUID(), leaseMs = 120_000,
  maxPagesPerCall = Infinity, maxReconcileSteps = Infinity, allowUnit = async () => true, jobFence = null, separatePhases = false, log = () => {} } = {}) {
  const event = (key, run, outcome, detail) => db.prepare(
    'INSERT INTO import_event (scope_key, run_key, outcome, at, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(key, run ?? null, outcome, now(), detail ?? null);
  const logOnly = (key, outcome, detail) => log({ scope: key, outcome, ...(detail && { detail }) });

  // Fencing: every mutation runs in one batch whose first statement fails (and rolls the batch back) unless this
  // importer still holds the lease with the epoch it acquired. A writer that was suspended past its lease, while
  // another took the scope, can change nothing: not a page, the cursor, the published pointer, availability,
  // the registry, the history or a snapshot. `run` additionally requires that run to be the published one.
  const fence = (lease, run) => db.prepare('INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND writer = ? AND lease_epoch = ?' +
    (run ? ' AND published_run = ?' : '') + ')').bind(lease.key, writer, lease.epoch, ...(run ? [run] : []));
  async function mutate(lease, statements, run) {
    try {
      const guards = jobFence ? [jobFence(), fence(lease, run)] : [fence(lease, run)];
      return (await db.batch([...guards, ...statements])).slice(guards.length);
    } catch (error) {
      if (leaseLost(error)) throw new LeaseLost('lease_lost');
      throw error;
    }
  }
  const note = async (lease, run, outcome, detail) => {
    await mutate(lease, [event(lease.key, run, outcome, detail)]);
    // Logs carry the scope key, outcome and reason only: no titles, filenames, cursors or credentials.
    logOnly(lease.key, outcome, detail);
  };

  async function leaseWrite(statement) {
    if (!jobFence) return statement.run();
    try {
      const results = await db.batch([jobFence(), statement]);
      return results[1];
    } catch (error) {
      if (leaseLost(error)) throw new LeaseLost('lease_lost');
      throw error;
    }
  }

  async function acquire(key) {
    await leaseWrite(db.prepare(`UPDATE scope SET lease_epoch = lease_epoch + (CASE WHEN writer IS ? THEN 0 ELSE 1 END), writer = ?, writer_until = ?
      WHERE scope_key = ? AND (writer IS NULL OR writer = ? OR writer_until < ?)`)
      .bind(writer, writer, now() + leaseMs, key, writer, now()));
    const row = await db.prepare('SELECT writer, lease_epoch FROM scope WHERE scope_key = ?').bind(key).first();
    return row?.writer === writer ? { key, epoch: row.lease_epoch } : null;
  }
  // Renewal keeps the epoch: it succeeds only if nobody took the scope since.
  const renew = async lease => (await leaseWrite(db.prepare('UPDATE scope SET writer_until = ? WHERE scope_key = ? AND writer = ? AND lease_epoch = ?')
    .bind(now() + leaseMs, lease.key, writer, lease.epoch))).meta.changes === 1;
  const release = lease => db.prepare('UPDATE scope SET writer = NULL, writer_until = NULL WHERE scope_key = ? AND writer = ? AND lease_epoch = ?')
    .bind(lease.key, writer, lease.epoch).run();

  async function abandon(lease, runKey, status, reason) {
    await mutate(lease, [
      ...(runKey ? [db.prepare("UPDATE import_run SET status = ?, finished_at = ? WHERE run_key = ? AND status IN ('staging', 'verified')")
        .bind(status, now(), runKey)] : []),
      event(lease.key, runKey, status, reason),
    ]);
    logOnly(lease.key, status, reason);
    return { outcome: status, runKey, reason };
  }

  // Live access. true: allowed; false: denied (the scope becomes unavailable to readers; history unchanged);
  // a transient failure changes nothing and the caller waits.
  async function checkAccess(lease, scope, runKey) {
    let allowed;
    try {
      allowed = await access(scope) === true;
    } catch (error) {
      if (transient(error)) return 'transient';
      allowed = false;
    }
    const current = await db.prepare('SELECT available FROM scope WHERE scope_key = ?').bind(lease.key).first('available');
    if (current !== (allowed ? 1 : 0)) {
      await mutate(lease, [
        db.prepare('UPDATE scope SET available = ?, access_checked_at = ? WHERE scope_key = ?').bind(allowed ? 1 : 0, now(), lease.key),
        event(lease.key, runKey, allowed ? 'available' : 'unavailable'),
      ]);
    }
    return allowed;
  }

  // Stages one page under the run: its digest, its rows, and the run's cursor, in one fenced transaction. A
  // page already staged with the same content is a replay and writes nothing.
  async function stage(lease, runKey, scope, reply, expected) {
    const occurrences = reply.occurrences;
    const pageDigest = await digest(occurrences);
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
    statements.push(db.prepare("UPDATE import_run SET pages_staged = pages_staged + 1, rows_staged = rows_staged + ? WHERE run_key = ? AND pages_staged = ? AND status = 'staging'")
      .bind(occurrences.length, runKey, expected));
    const results = await mutate(lease, statements);
    return results.at(-1).meta.changes === 1 ? 'staged' : 'order';
  }

  async function withLease(scope, task) {
    if (!validScope(scope)) throw new TypeError('Invalid scope.');
    const key = scopeKey(scope);
    let lease;
    try {
      await leaseWrite(db.prepare('INSERT INTO scope (scope_key, kind, origin, channel_id, topic_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (scope_key) DO NOTHING')
        .bind(key, scope.kind, scope.origin, scope.channelId, scope.topicId ?? null));
      lease = await acquire(key);
    } catch (error) {
      if (error instanceof LeaseLost) return { outcome: 'competing', reason: 'lease_lost' };
      throw error;
    }
    if (!lease) {
      logOnly(key, 'competing');
      return { outcome: 'competing' };
    }
    try {
      return await task(lease);
    } catch (error) {
      if (error instanceof LeaseLost) {
        logOnly(key, 'competing', 'lease_lost');
        return { outcome: 'competing', reason: 'lease_lost' };
      }
      throw error;
    } finally {
      await release(lease);
    }
  }

  // Imports (or resumes) the confirmed evidence of one inventory operation into its scope. Outcomes:
  // published (with `reconcile`: upsert, tombstone or done), replayed (already published), in_progress (page
  // budget reached), waiting (transient failure; nothing changed), waiting_quota (allowUnit refused), competing,
  // denied, stale, failed, superseded.
  const importScope = ({ operationId, scope }) => withLease(scope, lease => importLeased(lease, scope, operationId));

  async function importLeased(lease, scope, operationId) {
    const key = lease.key;
    const staging = await db.prepare("SELECT run_key FROM import_run WHERE scope_key = ? AND status = 'staging'").bind(key).first('run_key');
    const allowed = await checkAccess(lease, scope, staging);
    if (allowed === 'transient') return { outcome: 'waiting', reason: 'access_unconfirmed' };
    if (!allowed) return abandon(lease, staging, 'denied', 'access');
    let first;
    try {
      first = await evidence(operationId);
    } catch (error) {
      if (transient(error)) return { outcome: 'waiting', reason: 'evidence_unreachable' };
      first = null;
    }
    if (!first || first.stale) return abandon(lease, staging, 'stale', 'no_evidence');
    const problem = pageProblem(first, scope, null, 0);
    if (problem) return abandon(lease, staging, 'failed', problem);
    const watermark = first.watermark;
    const runKey = [key, watermark.runId, watermark.generation, watermark.head ?? ''].join('|');
    const current = await db.prepare('SELECT published_run FROM scope WHERE scope_key = ?').bind(key).first('published_run');
    if (current === runKey) {
      // A replay avoids staging. Lease and outstanding reconciliation may still write.
      logOnly(key, 'replayed', 'published');
      const phase = await reconcile(lease, runKey, { maxSteps: maxReconcileSteps });
      return { outcome: 'replayed', runKey, reconcile: phase, ...(quotaHit && { quota: true }) };
    }
    // Another watermark was being staged: it is no longer the confirmed evidence.
    if (staging && staging !== runKey) await abandon(lease, staging, 'superseded', 'newer_watermark');
    let run = await db.prepare('SELECT * FROM import_run WHERE run_key = ?').bind(runKey).first();
    if (!run) {
      await mutate(lease, [
        db.prepare(`INSERT INTO import_run (run_key, scope_key, evidence_run, generation, head, completed_at, coverage,
          expected_pages, expected_count, base_run, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?)`)
          .bind(runKey, key, watermark.runId, watermark.generation, watermark.head ?? '', watermark.completedAt ?? 0,
            first.coverage, first.pages, first.count, current ?? null, now()),
        event(key, runKey, 'started'),
      ]);
      run = await db.prepare('SELECT * FROM import_run WHERE run_key = ?').bind(runKey).first();
    } else if (run.status !== 'staging' && run.status !== 'verified') {
      if (run.status === 'published' || run.status === 'superseded' && run.reconciled_at !== null) {
        // Published earlier and superseded since: the evidence went back to an older run. Not imported again.
        return abandon(lease, null, 'stale', 'older_watermark');
      }
      // A run abandoned earlier (stale, denied, failed) with the same watermark resumes from its staged pages.
      await mutate(lease, [
        db.prepare("UPDATE import_run SET status = 'staging', finished_at = NULL, base_run = ? WHERE run_key = ?").bind(current ?? null, runKey),
        event(key, runKey, 'resumed'),
      ]);
      run = await db.prepare('SELECT * FROM import_run WHERE run_key = ?').bind(runKey).first();
    }
    if (run.base_run !== (current ?? null)) {
      // Something was published since this run started: its base is no longer the published view.
      await mutate(lease, [db.prepare('UPDATE import_run SET base_run = ? WHERE run_key = ?').bind(current ?? null, runKey)]);
    }
    let staged = run.pages_staged;
    let calls = 0;
    while (staged < run.expected_pages) {
      if (calls++ >= maxPagesPerCall) return { outcome: 'in_progress', runKey, pages: staged };
      // The lease is renewed page by page; if another writer took the scope, stop without writing.
      if (!await renew(lease)) throw new LeaseLost('lease_lost');
      let reply;
      try {
        reply = staged === 0 ? first : await evidence(operationId, { page: staged, watermark });
      } catch (error) {
        if (transient(error)) return { outcome: 'waiting', runKey, reason: 'evidence_unreachable', pages: staged };
        reply = null;
      }
      if (!reply || reply.stale) return abandon(lease, runKey, 'stale', reply?.stale ? 'watermark' : 'no_evidence');
      const problem = pageProblem(reply, scope, watermark, staged);
      if (problem) return abandon(lease, runKey, 'failed', problem);
      if (reply.pages !== run.expected_pages || reply.count !== run.expected_count) return abandon(lease, runKey, 'failed', 'shape');
      if (!await allowUnit({ kind: 'page', rows: reply.occurrences.length })) return { outcome: 'waiting_quota', runKey, pages: staged };
      const result = await stage(lease, runKey, scope, reply, staged);
      if (result === 'digest') return abandon(lease, runKey, 'failed', 'digest');
      if (result === 'order') return abandon(lease, runKey, 'failed', 'order');
      staged++;
      if (separatePhases) return { outcome: 'in_progress', runKey, pages: staged };
    }
    // Verification of the whole traversal: every page once, and every occurrence the evidence counted.
    const counted = await db.prepare('SELECT pages_staged, (SELECT count(*) FROM snapshot_item WHERE run_key = ?) AS rows FROM import_run WHERE run_key = ?')
      .bind(runKey, runKey).first();
    if (counted.pages_staged !== run.expected_pages || counted.rows !== run.expected_count) return abandon(lease, runKey, 'failed', 'count');
    if (!await allowUnit({ kind: 'publish', rows: 0 })) return { outcome: 'waiting_quota', runKey, pages: staged };
    // Access is checked again before anything becomes visible.
    const still = await checkAccess(lease, scope, runKey);
    if (still === 'transient') return { outcome: 'waiting', runKey, reason: 'access_unconfirmed', pages: staged };
    if (!still) return abandon(lease, runKey, 'denied', 'access');
    const base = (await db.prepare('SELECT base_run FROM import_run WHERE run_key = ?').bind(runKey).first('base_run'));
    // Publication: one compare-and-swap on the published pointer, fenced by the lease. The previous run stays
    // readable until this succeeds; if the pointer moved, nothing changes and the run is stale.
    const results = await mutate(lease, [
      db.prepare('UPDATE scope SET published_run = ? WHERE scope_key = ? AND published_run IS ?').bind(runKey, key, base),
      db.prepare("UPDATE import_run SET status = 'published', finished_at = ?, reconcile_phase = 'upsert', reconcile_cursor = 0 WHERE run_key = ? AND EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ?)")
        .bind(now(), runKey, key, runKey),
      db.prepare("UPDATE import_run SET status = 'superseded' WHERE run_key IS ? AND EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ?)")
        .bind(base, key, runKey),
      db.prepare("INSERT INTO import_event (scope_key, run_key, outcome, at) SELECT ?, ?, 'published', ? WHERE EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ?)")
        .bind(key, runKey, now(), key, runKey),
    ]);
    if (results[0].meta.changes !== 1) return abandon(lease, runKey, 'stale', 'published_moved');
    logOnly(key, 'published');
    if (separatePhases) return { outcome: 'published', runKey, reconcile: 'upsert' };
    const phase = await reconcile(lease, runKey, { maxSteps: maxReconcileSteps });
    return { outcome: 'published', runKey, pages: run.expected_pages, rows: run.expected_count, reconcile: phase, ...(quotaHit && { quota: true }) };
  }

  // Continues the registry reconciliation of a scope's published run (after a budget stop or a crash).
  const reconcileScope = ({ scope, maxSteps = maxReconcileSteps }) => withLease(scope, async lease => {
    const runKey = await db.prepare('SELECT published_run FROM scope WHERE scope_key = ?').bind(lease.key).first('published_run');
    if (!runKey) return { outcome: 'not_indexed' };
    const permitted = await checkAccess(lease, scope, runKey);
    if (permitted !== true) return { outcome: permitted === 'transient' ? 'waiting' : 'denied' };
    const phase = await reconcile(lease, runKey, { maxSteps });
    return { outcome: 'reconciling', runKey, reconcile: phase, ...(quotaHit && { quota: true }) };
  });

  // Brings the permanent registry in line with a published run, in bounded, resumable steps: first and last
  // observations, reappearance, retitles, then tombstones for items of this scope absent from the run. Every
  // step is fenced by the lease and by the run still being the published one: an older reconciliation can never
  // change what a newer publication established. Safe to repeat.
  // A reconciliation step refused by the budget: the phase is returned and the caller learns why.
  let quotaHit = false;
  const quota = phase => { quotaHit = true; return phase; };
  async function reconcile(lease, runKey, { maxSteps = Infinity } = {}) {
    const key = lease.key;
    quotaHit = false;
    let steps = 0;
    for (;;) {
      const run = await db.prepare('SELECT r.*, s.kind, s.origin, s.channel_id, s.topic_id, s.published_run FROM import_run r JOIN scope s USING (scope_key) WHERE r.run_key = ?')
        .bind(runKey).first();
      if (!run || run.published_run !== runKey || run.reconcile_phase === 'done' || !run.reconcile_phase) return run?.reconcile_phase ?? null;
      if (steps++ >= maxSteps) return run.reconcile_phase;
      if (!await renew(lease)) throw new LeaseLost('lease_lost');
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
        if (chunk.n && !await allowUnit({ kind: 'reconcile', rows: chunk.n })) return quota(run.reconcile_phase);
        if (!chunk.n) {
          await mutate(lease, [db.prepare("UPDATE import_run SET reconcile_phase = 'tombstone', reconcile_cursor = 0 WHERE run_key = ? AND reconcile_phase = 'upsert'").bind(runKey)], runKey);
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
              last_seen_at = excluded.last_seen_at, removed_run = NULL, removed_at = NULL
            WHERE directory_topic.removed_run IS NOT NULL OR directory_topic.title IS NOT excluded.title`)
            .bind(run.origin, run.channel_id, key, runKey, at, runKey, at, ...range) :
          // Unchanged rows are not rewritten: `last_run` is the last run that added, changed or brought back the
          // item; presence in the published snapshot is what shows it current (see docs/foundation-iii.md).
          db.prepare(`INSERT INTO occurrence (origin, channel_id, topic_id, message_id, scope_key, kind, filename, size_bytes, album_id, reply_to_id,
              first_run, first_seen_at, last_run, last_seen_at)
            SELECT ?, ?, ?, item_id, ?, kind, filename, size_bytes, album_id, reply_to_id, ?, ?, ?, ? FROM snapshot_item
            WHERE run_key = ? AND item_id > ? AND item_id <= ? ORDER BY item_id
            ON CONFLICT (origin, channel_id, topic_id, message_id) DO UPDATE SET kind = excluded.kind, filename = excluded.filename,
              size_bytes = excluded.size_bytes, album_id = excluded.album_id, reply_to_id = excluded.reply_to_id,
              last_run = excluded.last_run, last_seen_at = excluded.last_seen_at, removed_run = NULL, removed_at = NULL
            WHERE occurrence.removed_run IS NOT NULL OR occurrence.kind IS NOT excluded.kind OR occurrence.filename IS NOT excluded.filename
              OR occurrence.size_bytes IS NOT excluded.size_bytes OR occurrence.album_id IS NOT excluded.album_id
              OR occurrence.reply_to_id IS NOT excluded.reply_to_id`)
            .bind(run.origin, run.channel_id, run.topic_id, key, runKey, at, runKey, at, ...range);
        await mutate(lease, [
          history('appeared', 'r.' + idColumn + ' IS NULL'),
          history('reappeared', 'r.removed_run IS NOT NULL'),
          ...(directory ? [history('retitled', 'r.topic_id IS NOT NULL AND r.removed_run IS NULL AND r.title IS NOT i.title', 'r.title')] : []),
          upsert,
          db.prepare('UPDATE import_run SET reconcile_cursor = ? WHERE run_key = ? AND reconcile_cursor = ?').bind(chunk.last, runKey, run.reconcile_cursor),
        ], runKey);
        continue;
      }
      // Tombstones: live items of this scope that this complete traversal did not find, walked once in ID order
      // (a cursor, so reads stay linear in the scope's size).
      const chunk = await db.prepare(`SELECT max(${idColumn}) AS last, count(*) AS n FROM (SELECT ${idColumn} FROM ${table}
        WHERE scope_key = ? AND removed_run IS NULL AND ${idColumn} > ? ORDER BY ${idColumn} LIMIT ${reconcileChunk})`)
        .bind(key, run.reconcile_cursor).first();
      if (chunk.n && !await allowUnit({ kind: 'tombstone', rows: chunk.n })) return quota(run.reconcile_phase);
      if (!chunk.n) {
        await mutate(lease, [
          db.prepare("UPDATE import_run SET reconcile_phase = 'done', reconciled_at = ? WHERE run_key = ?").bind(at, runKey),
          db.prepare('UPDATE scope SET history_run = ? WHERE scope_key = ?').bind(runKey, key),
          event(key, runKey, 'reconciled'),
        ], runKey);
        continue;
      }
      const absent = `FROM ${table} WHERE scope_key = ? AND removed_run IS NULL AND ${idColumn} > ? AND ${idColumn} <= ?
        AND NOT EXISTS (SELECT 1 FROM snapshot_item i WHERE i.run_key = ? AND i.item_id = ${table}.${idColumn})`;
      const window = [key, run.reconcile_cursor, chunk.last, runKey];
      await mutate(lease, [
        db.prepare(`INSERT OR IGNORE INTO item_history (scope_key, item_id, run_key, event, observed_at)
          SELECT ?, ${idColumn}, ?, 'removed', ? ${absent}`).bind(key, runKey, at, ...window),
        db.prepare(`UPDATE ${table} SET removed_run = ?, removed_at = ? WHERE (origin, channel_id, ${directory ? 'topic_id' : 'topic_id, message_id'}) IN
          (SELECT origin, channel_id, ${directory ? 'topic_id' : 'topic_id, message_id'} ${absent})`).bind(runKey, at, ...window),
        db.prepare('UPDATE import_run SET reconcile_cursor = ? WHERE run_key = ? AND reconcile_cursor = ?').bind(chunk.last, runKey, run.reconcile_cursor),
      ], runKey);
    }
  }

  // Retention of staged snapshots: runs that are neither published nor still staging, and the previous
  // published run once its successor is reconciled, lose their snapshot rows in bounded steps. Runs, pages,
  // outcomes, the registry and history are kept.
  async function pruneSnapshots({ olderThan = now(), limit = 2000 } = {}) {
    const runs = await db.prepare(`SELECT r.run_key FROM import_run r JOIN scope s USING (scope_key)
      WHERE r.status = 'superseded' AND r.reconciled_at IS NOT NULL AND coalesce(r.finished_at, r.started_at) <= ?
        AND (s.history_run IS s.published_run) AND r.run_key IS NOT s.published_run
        AND EXISTS (SELECT 1 FROM snapshot_item i WHERE i.run_key = r.run_key) LIMIT 20`).bind(olderThan).all();
    let removed = 0;
    for (const { run_key: runKey } of runs.results) {
      // The conditions are checked again in the statement itself: a run that became published, or whose
      // successor is not reconciled any more, keeps its rows.
      const result = await db.prepare(`DELETE FROM snapshot_item WHERE run_key = ? AND item_id IN (SELECT item_id FROM snapshot_item WHERE run_key = ? LIMIT ?)
        AND EXISTS (SELECT 1 FROM import_run r JOIN scope s USING (scope_key) WHERE r.run_key = ?
          AND r.status = 'superseded' AND r.reconciled_at IS NOT NULL AND s.history_run IS s.published_run AND s.published_run IS NOT r.run_key)`)
        .bind(runKey, runKey, limit - removed, runKey).run();
      removed += result.meta.changes;
      if (removed >= limit) break;
    }
    return { removed };
  }

  return { importScope, reconcileScope, pruneSnapshots };
}
