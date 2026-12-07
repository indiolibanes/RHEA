// Foundation III importer: copies the confirmed, completed inventory evidence of one scope into the collection
// index, resumably, and publishes it only after the whole traversal was staged and verified.
//
// Inputs are injected, so the importer runs wherever the evidence is reachable and can be tested in isolation:
//   evidence(operationId, { page, watermark })  the reader's internal `maintenance.evidence` (format v2)
//   access(scope)                                live membership check of the scope (`forumaccess`); true or false
//   db                                           a D1 binding (or the local emulator)
// Nothing here is exposed over HTTP or MCP.

export const evidenceFormat = 'rhea-inventory-evidence-v2';
export const deltaFormat = 'rhea-inventory-delta-v1';
// Published layers per run before the scope needs a full traversal (the view merges them on every read).
export const maxLayers = 64;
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

// One delta page, checked against the scope, the delta and the published base it must extend.
function deltaProblem(reply, scope, deltaId, page) {
  if (!reply || reply.format !== deltaFormat || reply.kind !== 'delta') return 'format';
  const s = reply.scope;
  if (scope.kind !== 'publications' || !s || s.kind !== 'publications' || s.origin !== scope.origin || s.channelId !== scope.channelId ||
      s.topicId !== scope.topicId) return 'scope';
  if (reply.deltaId !== deltaId || (reply.prev !== null && typeof reply.prev !== 'string')) return 'delta';
  const b = reply.base;
  if (!b || typeof b.runId !== 'string' || !Number.isSafeInteger(b.generation) || (typeof b.head !== 'string' && b.head !== null)) return 'base';
  const r = reply.range;
  if (!r || !Number.isSafeInteger(r.after) || !Number.isSafeInteger(r.through) || r.after < 0 || r.through < r.after) return 'range';
  if (reply.page !== page || !Number.isSafeInteger(reply.pages) || reply.pages < 0 || (reply.pages && page >= reply.pages) ||
      !Number.isSafeInteger(reply.count) || reply.count < 0 || !Number.isSafeInteger(reply.completedAt)) return 'page';
  if (!Number.isSafeInteger(reply.added) || reply.added < 0 || reply.added > reply.count ||
      reply.next !== (page + 1 < reply.pages ? page + 1 : null) || !Array.isArray(reply.occurrences) ||
      (reply.pages === 0 && (reply.count !== 0 || reply.occurrences.length))) return 'shape';
  for (const row of reply.occurrences) {
    if (!Number.isSafeInteger(row?.messageId) || row.messageId > r.through || row.origin !== scope.origin || row.channelId !== scope.channelId || row.topicId !== scope.topicId || !(row.messageId > 0)) return 'occurrence_scope';
  }
  return null;
}

export function collectionImporter({ db, evidence, access, now = Date.now, deltaEvidence = async () => null, writer = crypto.randomUUID(), leaseMs = 120_000,
  maxPagesPerCall = Infinity, maxReconcileSteps = Infinity, allowUnit = async () => true, jobFence = null, separatePhases = false, log = () => {} } = {}) {
  const event = (key, run, outcome, detail) => db.prepare(
    'INSERT INTO import_event (scope_key, run_key, outcome, at, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(key, run ?? null, outcome, now(), detail ?? null);
  const logOnly = (key, outcome, detail) => log({ scope: key, outcome, ...(detail && { detail }) });

  // Fencing: every mutation runs in one batch whose first statement fails (and rolls the batch back) unless this
  // importer still holds the lease with the epoch it acquired. A writer that was suspended past its lease, while
  // another took the scope, can change nothing: not a page, the cursor, the published pointer, availability,
  // the registry, the history or a snapshot. `run` additionally requires that run to be the published one.
  const fence = (lease, run) => db.prepare('INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND writer = ? AND lease_epoch = ? AND writer_until > ?' +
    (run ? ' AND published_run = ?' : '') + ')').bind(lease.key, writer, lease.epoch, now(), ...(run ? [run] : []));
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
  const renew = async lease => (await leaseWrite(db.prepare('UPDATE scope SET writer_until = ? WHERE scope_key = ? AND writer = ? AND lease_epoch = ? AND writer_until > ?')
    .bind(now() + leaseMs, lease.key, writer, lease.epoch, now()))).meta.changes === 1;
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
    const previous = await db.prepare('SELECT published_run, history_run, published_seq, history_seq FROM scope WHERE scope_key=?').bind(key).first();
    const current = previous.published_run;
    if (current && current !== runKey && (current !== previous.history_run || previous.history_seq < previous.published_seq)) {
      // A new full may supersede the job, but every visible generation still owns its history.
      const phase = current !== previous.history_run ? await reconcile(lease, current, { maxSteps: maxReconcileSteps }) :
        await reconcileLayers(lease, current, { maxSteps: maxReconcileSteps });
      if (quotaHit) return { outcome: 'waiting_quota', runKey };
      if (separatePhases || phase !== 'done') return { outcome: 'in_progress', runKey };
      if (previous.history_run !== current && previous.history_seq < previous.published_seq) return { outcome: 'in_progress', runKey };
    }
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
      // A newer traversal replaces the base and every layer over it: the view becomes (this run, 0).
      db.prepare('UPDATE scope SET published_run = ?, published_seq = 0, history_seq = 0, synced_at = NULL, delta_gap = 0 WHERE scope_key = ? AND published_run IS ?').bind(runKey, key, base),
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


  // ---- Deltas (Foundation III-F) -------------------------------------------------------------------------
  //
  // Applies one completed delta of the published run as the next layer: validate every page, require that the
  // delta extends exactly the published view (same run, `prev` = the delta at published_seq), stage its pages
  // fenced by the lease, verify, re-check access, then publish with one compare-and-swap of published_seq. The
  // previous view stays readable until that succeeds. The registry is then brought up to date upsert-only, layer
  // by layer, after the run's own reconciliation: no tombstones, ever. Outcomes as importScope, plus `stale`
  // with reason `base_changed` (the delta extends another run: never applied) or `chain` (an earlier delta is
  // missing: the job waits or a full traversal is needed) and `needs_full` (too many layers).
  const applyDelta = ({ operationId, deltaId, scope }) => withLease(scope, lease => applyDeltaLeased(lease, scope, operationId, deltaId));

  async function applyDeltaLeased(lease, scope, operationId, deltaId) {
    const key = lease.key;
    const layerOf = id => db.prepare('SELECT * FROM delta_layer WHERE delta_id = ?').bind(id).first();
    const view = () => db.prepare('SELECT published_run, published_seq, history_run, history_seq FROM scope WHERE scope_key = ?').bind(key).first();
    const end = async (status, reason) => {
      await mutate(lease, [
        db.prepare("UPDATE delta_layer SET status = ? WHERE delta_id = ? AND status = 'staging' AND run_key IN (SELECT run_key FROM import_run WHERE scope_key=?)").bind(status, deltaId,key),
        event(key, null, status === 'failed' ? 'failed' : 'stale', 'delta:' + reason),
      ]);
      logOnly(key, status, 'delta:' + reason);
      return { outcome: status, reason };
    };
    let layer = await layerOf(deltaId);
    let current = await view();
    if (layer?.status === 'published') {
      logOnly(key, 'replayed', 'delta');
      if (layer.run_key !== current?.published_run) return { outcome: 'stale', reason: 'base_changed' };
      const phase = await reconcileLayers(lease, current.published_run, { maxSteps: maxReconcileSteps });
      return { outcome: 'replayed', reconcile: phase, ...(quotaHit && { quota: true }) };
    }
    if (!current?.published_run) return { outcome: 'stale', reason: 'not_indexed' };
    const allowed = await checkAccess(lease, scope, current.published_run);
    if (allowed === 'transient') return { outcome: 'waiting', reason: 'access_unconfirmed' };
    // Denied access interrupts (the scope is unavailable to readers); the layer and the chain stay resumable.
    if (!allowed) return { outcome: 'denied', reason: 'access' };
    let first;
    try {
      first = await deltaEvidence(operationId, deltaId, { page: 0 });
    } catch (error) {
      if (transient(error)) return { outcome: 'waiting', reason: 'evidence_unreachable' };
      first = null;
    }
    if (!first || first.stale) return end('stale', 'no_evidence');
    const problem = deltaProblem(first, scope, deltaId, 0);
    if (problem) return end('failed', problem);
    const runKey = [key, first.base.runId, first.base.generation, first.base.head ?? ''].join('|');
    // Never applied over another generation: the delta must extend the run that is published now.
    if (runKey !== current.published_run) return end('stale', 'base_changed');
    if (current.published_seq >= maxLayers) return { outcome: 'needs_full', reason: 'layers' };
    const tip = current.published_seq ? await db.prepare("SELECT delta_id, range_through FROM delta_layer WHERE run_key = ? AND seq = ? AND status = 'published'")
      .bind(runKey, current.published_seq).first() : null;
    const frontier = tip?.range_through ?? await db.prepare('SELECT coalesce(max(item_id),0) AS frontier FROM snapshot_item WHERE run_key=?').bind(runKey).first('frontier');
    if (first.range.after !== frontier || first.prev !== (tip?.delta_id ?? null)) return { outcome: 'stale', reason: 'chain' };
    const seq = current.published_seq + 1;
    if (layer && (first.pages !== layer.expected_pages || first.count !== layer.expected_count ||
        first.completedAt !== layer.completed_at || first.range.after !== layer.range_after ||
        first.range.through !== layer.range_through || first.prev !== layer.prev_delta ||
        first.added !== layer.expected_added || layer.run_key !== runKey || layer.seq !== seq)) return end('failed', 'shape');
    if (layer?.pages_staged) {
      const stored = await db.prepare('SELECT digest FROM delta_page WHERE delta_id=? AND page=0').bind(deltaId).first('digest');
      if (stored !== await digest(first.occurrences)) return end('failed', 'digest');
    }
    if (!layer) {
      await mutate(lease, [db.prepare(`INSERT INTO delta_layer (delta_id, run_key, seq, prev_delta, range_after, range_through, completed_at,
        expected_pages, expected_count, expected_added, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?)`)
        .bind(deltaId, runKey, seq, first.prev ?? null, first.range.after, first.range.through, first.completedAt, first.pages, first.count, first.added, now())], runKey);
    } else if (layer.status !== 'staging') {
      await mutate(lease, [db.prepare("UPDATE delta_layer SET status = 'staging' WHERE delta_id = ?").bind(deltaId)], runKey);
    }
    layer = await layerOf(deltaId);
    let staged = layer.pages_staged;
    let calls = 0;
    while (staged < layer.expected_pages) {
      if (calls++ >= maxPagesPerCall) return { outcome: 'in_progress', pages: staged };
      if (!await renew(lease)) throw new LeaseLost('lease_lost');
      let reply;
      try {
        reply = staged === 0 ? first : await deltaEvidence(operationId, deltaId, { page: staged });
      } catch (error) {
        if (transient(error)) return { outcome: 'waiting', reason: 'evidence_unreachable', pages: staged };
        reply = null;
      }
      if (!reply || reply.stale) return end('stale', 'no_evidence');
      const issue = deltaProblem(reply, scope, deltaId, staged);
      if (issue) return end('failed', issue);
      if (reply.completedAt !== layer.completed_at || reply.range.after !== layer.range_after || reply.range.through !== layer.range_through ||
          reply.added !== layer.expected_added || reply.pages !== layer.expected_pages || reply.count !== layer.expected_count || (reply.prev ?? null) !== (layer.prev_delta ?? null) ||
          [key, reply.base.runId, reply.base.generation, reply.base.head ?? ''].join('|') !== runKey) return end('failed', 'shape');
      if (!await allowUnit({ kind: 'delta_page', rows: reply.occurrences.length })) return { outcome: 'waiting_quota', pages: staged };
      const pageDigest = await digest(reply.occurrences);
      const existing = await db.prepare('SELECT digest FROM delta_page WHERE delta_id = ? AND page = ?').bind(deltaId, staged).first('digest');
      if (existing && existing !== pageDigest) return end('failed', 'digest');
      if (!existing) {
        const statements = [db.prepare('INSERT INTO delta_page (delta_id, page, rows, digest) VALUES (?, ?, ?, ?)').bind(deltaId, staged, reply.occurrences.length, pageDigest)];
        for (let index = 0; index < reply.occurrences.length; index += 10) {
          const chunk = reply.occurrences.slice(index, index + 10);
          statements.push(db.prepare('INSERT INTO delta_item (delta_id, run_key, layer_seq, item_id, page, kind, filename, size_bytes, album_id, reply_to_id) VALUES ' +
            chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ') + ' ON CONFLICT (delta_id, item_id) DO NOTHING')
            .bind(...chunk.flatMap(row => { const [id, , ...rest] = itemOf(scope, row); return [deltaId, runKey, seq, id, staged, ...rest]; })));
        }
        statements.push(db.prepare("UPDATE delta_layer SET pages_staged = pages_staged + 1, rows_staged = rows_staged + ? WHERE delta_id = ? AND pages_staged = ? AND status = 'staging'")
          .bind(reply.occurrences.length, deltaId, staged));
        const results = await mutate(lease, statements, runKey);
        if (results.at(-1).meta.changes !== 1) return end('failed', 'order');
      }
      staged++;
      if (separatePhases) return { outcome: 'in_progress', pages: staged };
    }
    const counted = await db.prepare('SELECT pages_staged, (SELECT count(*) FROM delta_item WHERE delta_id = ?) AS rows FROM delta_layer WHERE delta_id = ?')
      .bind(deltaId, deltaId).first();
    if (counted.pages_staged !== layer.expected_pages || counted.rows !== layer.expected_count) return end('failed', 'count');
    const observed = await db.prepare('SELECT count(*) AS added, coalesce(max(item_id), ?) AS frontier FROM delta_item WHERE delta_id=? AND item_id>?')
      .bind(layer.range_after, deltaId, layer.range_after).first();
    if (observed.added !== layer.expected_added || observed.frontier !== layer.range_through) return end('failed', 'range');
    if (!await allowUnit({ kind: 'publish', rows: 0 })) return { outcome: 'waiting_quota', pages: staged };
    const still = await checkAccess(lease, scope, runKey);
    if (still === 'transient') return { outcome: 'waiting', reason: 'access_unconfirmed', pages: staged };
    if (!still) return { outcome: 'denied', reason: 'access', pages: staged };
    // Publication: the view moves from (run, seq - 1) to (run, seq) in one compare-and-swap, fenced by the lease
    // and by the run still being the published one. Readers see the previous view or this one, never a mix.
    const results = await mutate(lease, [
      db.prepare('UPDATE scope SET published_seq = ?, synced_at = ? WHERE scope_key = ? AND published_run = ? AND published_seq = ?')
        .bind(seq, now(), key, runKey, seq - 1),
      db.prepare(`UPDATE delta_layer SET status = 'published', published_at = ?, added = (SELECT count(*) FROM delta_item d WHERE d.delta_id = delta_layer.delta_id
          AND NOT EXISTS (SELECT 1 FROM snapshot_item i WHERE i.run_key = delta_layer.run_key AND i.item_id = d.item_id)
          AND NOT EXISTS (SELECT 1 FROM delta_item e JOIN delta_layer l ON l.delta_id = e.delta_id WHERE l.run_key = delta_layer.run_key
            AND l.status = 'published' AND l.seq < delta_layer.seq AND e.item_id = d.item_id))
        WHERE delta_id = ? AND seq = ? AND status = 'staging' AND EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ? AND published_seq = ?)`)
        .bind(now(), deltaId, seq, key, runKey, seq),
      db.prepare("INSERT INTO import_event (scope_key, run_key, outcome, at, detail) SELECT ?, ?, 'published', ?, ? WHERE EXISTS (SELECT 1 FROM scope WHERE scope_key = ? AND published_run = ? AND published_seq = ?)")
        .bind(key, runKey, now(), 'delta:' + seq, key, runKey, seq),
    ], runKey);
    if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) return end('stale', 'published_moved');
    logOnly(key, 'published', 'delta');
    if (separatePhases) return { outcome: 'published', reconcile: 'layers' };
    const phase = await reconcileLayers(lease, runKey, { maxSteps: maxReconcileSteps });
    return { outcome: 'published', seq, reconcile: phase, ...(quotaHit && { quota: true }) };
  }

  // Brings published layers into the registry in order: first and last observations, reappearance; never a
  // removal. Waits for the run's own reconciliation (its tombstones are decided by the full traversal alone).
  // Returns 'done', 'layers' (more to do) or 'waiting_full'. Fenced by the lease and the published run.
  async function reconcileLayers(lease, runKey, { maxSteps = Infinity } = {}) {
    const key = lease.key;
    quotaHit = false;
    let steps = 0;
    for (;;) {
      const state = await db.prepare('SELECT s.*, (SELECT reconcile_phase FROM import_run WHERE run_key = s.published_run) AS phase FROM scope s WHERE scope_key = ?')
        .bind(key).first();
      if (!state || state.published_run !== runKey) return null;
      if (state.history_seq >= state.published_seq) return 'done';
      if (state.history_run !== runKey) return 'waiting_full';
      if (steps++ >= maxSteps) return 'layers';
      if (!await renew(lease)) throw new LeaseLost('lease_lost');
      const seq = state.history_seq + 1;
      const layer = await db.prepare("SELECT * FROM delta_layer WHERE run_key = ? AND seq = ? AND status = 'published'").bind(runKey, seq).first();
      if (!layer) return 'waiting_full';
      const at = now();
      const chunk = await db.prepare('SELECT max(item_id) AS last, count(*) AS n FROM (SELECT item_id FROM delta_item WHERE delta_id = ? AND item_id > ? ORDER BY item_id LIMIT ?)')
        .bind(layer.delta_id, layer.reconcile_cursor, reconcileChunk).first();
      // The layer key in the registry: run and position, so a later full run is distinguishable.
      const layerKey = runKey + '#' + seq;
      const advance = db.prepare('UPDATE scope SET history_seq = ? WHERE scope_key = ? AND history_seq = ? AND published_seq >= ?').bind(seq, key, seq - 1, seq);
      if (!chunk.n) {
        await mutate(lease, [
          db.prepare('UPDATE delta_layer SET reconciled_at = ? WHERE delta_id = ?').bind(at, layer.delta_id), advance,
          event(key, runKey, 'reconciled', 'delta:' + seq),
        ], runKey);
        continue;
      }
      if (!await allowUnit({ kind: 'reconcile', rows: chunk.n })) return quota('layers');
      const range = [layer.delta_id, layer.reconcile_cursor, chunk.last];
      const match = 'r.origin = ? AND r.channel_id = ? AND r.topic_id = ? AND r.message_id = i.item_id';
      const matchParams = [state.origin, state.channel_id, state.topic_id];
      const history = (eventName, condition) => db.prepare(`INSERT OR IGNORE INTO item_history (scope_key, item_id, run_key, event, observed_at)
        SELECT ?, i.item_id, ?, '${eventName}', ? FROM delta_item i LEFT JOIN occurrence r ON ${match}
        WHERE i.delta_id = ? AND i.item_id > ? AND i.item_id <= ? AND ${condition}`).bind(key, layerKey, at, ...matchParams, ...range);
      await mutate(lease, [
        history('appeared', 'r.message_id IS NULL'),
        history('reappeared', 'r.removed_run IS NOT NULL'),
        db.prepare(`INSERT INTO occurrence (origin, channel_id, topic_id, message_id, scope_key, kind, filename, size_bytes, album_id, reply_to_id,
            first_run, first_seen_at, last_run, last_seen_at)
          SELECT ?, ?, ?, item_id, ?, kind, filename, size_bytes, album_id, reply_to_id, ?, ?, ?, ? FROM delta_item
          WHERE delta_id = ? AND item_id > ? AND item_id <= ? ORDER BY item_id
          ON CONFLICT (origin, channel_id, topic_id, message_id) DO UPDATE SET kind = excluded.kind, filename = excluded.filename,
            size_bytes = excluded.size_bytes, album_id = excluded.album_id, reply_to_id = excluded.reply_to_id,
            last_run = excluded.last_run, last_seen_at = excluded.last_seen_at, removed_run = NULL, removed_at = NULL
          WHERE occurrence.removed_run IS NOT NULL OR occurrence.kind IS NOT excluded.kind OR occurrence.filename IS NOT excluded.filename
            OR occurrence.size_bytes IS NOT excluded.size_bytes OR occurrence.album_id IS NOT excluded.album_id
            OR occurrence.reply_to_id IS NOT excluded.reply_to_id`)
          .bind(state.origin, state.channel_id, state.topic_id, key, layerKey, at, layerKey, at, ...range),
        db.prepare('UPDATE delta_layer SET reconcile_cursor = ? WHERE delta_id = ? AND reconcile_cursor = ?').bind(chunk.last, layer.delta_id, layer.reconcile_cursor),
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
    // Layers of a run that is no longer published, once its successor is reconciled, lose their items too.
    if (removed < limit) {
      const layers = await db.prepare(`SELECT l.delta_id FROM delta_layer l JOIN import_run r ON r.run_key = l.run_key JOIN scope s ON s.scope_key = r.scope_key
        WHERE r.run_key IS NOT s.published_run AND s.history_run IS s.published_run AND coalesce(l.published_at, l.started_at) <= ?
          AND EXISTS (SELECT 1 FROM delta_item i WHERE i.delta_id = l.delta_id) LIMIT 20`).bind(olderThan).all();
      for (const { delta_id: id } of layers.results) {
        const result = await db.prepare(`DELETE FROM delta_item WHERE delta_id = ? AND item_id IN (SELECT item_id FROM delta_item WHERE delta_id = ? LIMIT ?)
          AND EXISTS (SELECT 1 FROM delta_layer l JOIN scope s ON s.published_run IS NOT l.run_key AND s.history_run IS s.published_run
            AND s.scope_key = (SELECT scope_key FROM import_run WHERE run_key = l.run_key) WHERE l.delta_id = ?)`)
          .bind(id, id, limit - removed, id).run();
        removed += result.meta.changes;
        if (removed >= limit) break;
      }
    }
    return { removed };
  }

  return { importScope, reconcileScope, pruneSnapshots, applyDelta };
}
