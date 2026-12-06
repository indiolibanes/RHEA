// Ingestion engine (Foundation III-C): persistent jobs in D1, a daily write budget, discovery of new evidence
// through the gateway, and bounded units of work that any later invocation can continue. It drives the existing
// importer; it does not re-implement it.
//
// Nothing runs unless a scope is on `approved_scope` (not revoked) and the caller runs a tick (a Cron Trigger or
// an owner action in the future Worker; neither is enabled here). Progress is persisted after every unit, so no
// unit depends on `waitUntil` or on a later invocation happening.
import { collectionImporter, transient } from './importer.mjs';

export const defaultDailyRows = 50_000;
// Kept back from the daily budget so that a unit already started, its recovery and the bookkeeping can finish.
export const defaultReserveRows = 2_000;
const activeStates = ['queued', 'running', 'waiting_evidence', 'waiting_quota', 'waiting_connector', 'interrupted', 'reconciling'];
// 'running' is runnable again only once its claim expired (the invocation that held it died).
const runnableStates = ['queued', 'running', 'waiting_evidence', 'waiting_quota', 'waiting_connector', 'interrupted', 'reconciling'];
const maxBackoffMs = 60 * 60_000;
// Provider quota errors (D1 Free plan), as documented: https://developers.cloudflare.com/d1/observability/debug-d1/
const providerQuota = /exceeded D1's free tier daily row (?:read|write) limit|Exceeded maximum DB size|maximum account storage limit/i;

export const utcDay = at => new Date(at).toISOString().slice(0, 10);
export const nextUtcMidnight = at => Date.UTC(new Date(at).getUTCFullYear(), new Date(at).getUTCMonth(), new Date(at).getUTCDate() + 1);
const scopeKeyOf = ({ kind, origin, channelId, topicId }) => kind + ':' + origin + ':' + channelId + (kind === 'publications' ? ':' + topicId : '');
const scopeOf = key => {
  const [kind, origin, channelId, topic] = key.split(':');
  return kind === 'publications' ? { kind, origin, channelId, topicId: Number(topic) } : { kind, origin, channelId };
};

// Estimated D1 rows written by one unit, conservatively (index entries included; see docs/foundation-iii.md).
// page: snapshot rows + page, cursor and fence; reconcile: up to history + registry row + index entry per item;
// tombstone: history + registry update + index entry per absent item (bounded by the chunk); publish: pointer and run.
export const unitCost = ({ kind, rows }) => kind === 'delta_page' ? 2 * rows + 8 : kind === 'page' ? rows + 8 : kind === 'reconcile' || kind === 'tombstone' ? rows * 6 + 12 : 8;

// Wraps a D1 binding to sum what D1 reports (meta.rows_written, rows_read) for the budget ledger.
export function meteredDb(db) {
  const totals = { rowsWritten: 0, rowsRead: 0, queries: 0, statements: 0, measuredStatements: 0, reported: false };
  const add = meta => {
    if (!meta) return;
    const hasWrites = Number.isFinite(meta.rows_written);
    const hasReads = Number.isFinite(meta.rows_read);
    if (hasWrites) { totals.rowsWritten += meta.rows_written; totals.reported = true; }
    if (hasReads) totals.rowsRead += meta.rows_read;
    if (hasWrites && hasReads) totals.measuredStatements++;
  };
  const execute = async (statement, method) => {
    totals.queries++;
    totals.statements++;
    const result = await statement[method]();
    add(result.meta);
    return result;
  };
  // No spreading: a D1 prepared statement keeps its methods on its prototype.
  const wrap = statement => ({
    inner: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: async column => {
      const result = await execute(statement, 'all');
      const row = result.results[0];
      return row ? (column === undefined ? row : row[column]) : null;
    },
    all: () => execute(statement, 'all'),
    raw: () => execute(statement, 'raw'),
    run: () => execute(statement, 'run'),
  });
  return {
    totals,
    db: {
      prepare: sql => wrap(db.prepare(sql)),
      batch: async statements => {
        totals.queries++;
        totals.statements += statements.length;
        const results = await db.batch(statements.map(item => item.inner ?? item));
        for (const result of results) add(result.meta);
        return results;
      },
    },
  };
}

export function ingestionEngine({ db, gateway, now = Date.now, dailyRows = defaultDailyRows, reserveRows = defaultReserveRows,
  writer = crypto.randomUUID(), onlyScope = null, onlyOperation = null, onlyRun = null, owner = null, databaseClock = false, log = () => {} }) {
  if (!Number.isSafeInteger(dailyRows) || dailyRows < reserveRows * 2) throw new TypeError('The daily budget is too small.');

  async function budget() {
    const day = utcDay(now());
    await db.prepare('INSERT INTO budget_day (day, limit_rows, updated_at) VALUES (?, ?, ?) ON CONFLICT (day) DO NOTHING').bind(day, dailyRows, now()).run();
    const row = await db.prepare('SELECT * FROM budget_day WHERE day = ?').bind(day).first();
    // Whichever is larger, the estimate made before each unit or what D1 reported: conservative.
    const used = Math.max(row.estimated, row.reported);
    return { day, used, limit: Math.min(row.limit_rows, dailyRows), remaining: Math.min(row.limit_rows, dailyRows) - used - reserveRows,
      exhausted: row.exhausted_at !== null };
  }
  // Reserve before I/O. Unsettled reservations stay spent for their UTC day after a crash.
  const reserve = async (day, cost, claim = null) => {
    if (day !== utcDay(now())) return false;
    const result = await db.prepare(`UPDATE budget_day SET estimated = estimated + ?, updated_at = ?
      WHERE day = ? AND (? = 0 OR day = date('now')) AND exhausted_at IS NULL AND (? IS NULL OR EXISTS
        (SELECT 1 FROM ingestion_job j JOIN approved_scope a USING (scope_key)
        WHERE j.job_id = ? AND j.runner = ? AND j.version = ? AND a.paused_at IS NULL AND a.revoked_at IS NULL AND j.runner_until > ?))
        AND max(estimated, reported) + ? <= min(limit_rows, ?) - ?`)
      .bind(cost, now(), day, Number(databaseClock), claim?.job_id ?? null, claim?.job_id ?? null, claim?.runner ?? null, claim?.version ?? null, now(), cost, dailyRows, reserveRows).run();
    return result.meta.changes === 1;
  };
  const charge = (day, reserved, metered) => db.prepare(`UPDATE budget_day SET estimated = estimated + ?, reported = reported + ?,
    rows_read = rows_read + ?, queries = queries + ?, updated_at = ? WHERE day = ?`)
    .bind(Math.max(0, metered.rowsWritten - reserved), metered.rowsWritten, metered.rowsRead, metered.queries, now(), day).run();

  // Discovery: new confirmed evidence for approved scopes becomes a job. A watermark already published, or
  // already queued, makes nothing; a newer watermark supersedes the older job of the same scope.
  async function discover() {
    const offered = await gateway.discover();
    if (onlyScope && offered.some(item => scopeKeyOf(item.scope) === onlyScope &&
        (!Number.isSafeInteger(item.count) || item.count > 200 || item.count < 0))) throw new Error('Pilot count outside approved bounds.');
    const approved = new Map((await db.prepare('SELECT scope_key, priority FROM approved_scope WHERE revoked_at IS NULL AND (? IS NULL OR approved_by = ?)').bind(owner, owner).all())
      .results.map(row => [row.scope_key, row.priority]));
    const created = [];
    for (const item of offered) {
      const key = scopeKeyOf(item.scope);
      if ((onlyScope && key !== onlyScope) || !approved.has(key) || !['verified', 'empty'].includes(item.coverage)) continue;
      const w = item.watermark;
      const runKey = [key, w.runId, w.generation, w.head ?? ''].join('|');
      if ((onlyRun && runKey !== onlyRun) || (onlyOperation && item.operationId !== onlyOperation)) continue;
      const state = await db.prepare('SELECT published_run, history_run FROM scope WHERE scope_key = ?').bind(key).first();
      if (state?.published_run === runKey) {
        const job = await offerDelta(item, key, runKey, approved.get(key));
        if (job) created.push(job);
        continue;
      }
      if (state?.published_run !== state?.history_run) continue;
      const exists = await db.prepare('SELECT job_id FROM ingestion_job WHERE scope_key = ? AND evidence_run = ? AND generation = ? AND head = ?')
        .bind(key, w.runId, w.generation, w.head ?? '').first('job_id');
      if (exists) continue;
      const day = await budget();
      if (!await reserve(day.day, 16)) break;
      const jobId = crypto.randomUUID();
      await db.batch([
        db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS
          (SELECT 1 FROM approved_scope WHERE scope_key = ? AND revoked_at IS NULL AND (? IS NULL OR approved_by = ?))`)
          .bind(key, owner, owner),
        db.prepare(`UPDATE ingestion_job SET state = 'cancelled', result = 'superseded', updated_at = ?, version = version + 1
          WHERE scope_key = ? AND state IN (${activeStates.map(() => '?').join(', ')})`).bind(now(), key, ...activeStates),
        db.prepare(`INSERT INTO ingestion_job (job_id, scope_key, operation_id, evidence_run, generation, head, pages, count, state, priority,
          created_at, updated_at, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
          .bind(jobId, key, item.operationId, w.runId, w.generation, w.head ?? '', item.pages, item.count, approved.get(key), now(), now(), now()),
      ]);
      created.push(jobId);
    }
    return created;
  }

  // The next delta of a published run, as its own job. One job per scope at a time, and never in front of a full
  // job: a full traversal always takes precedence (its job cancels pending deltas; a delta never cancels it).
  // Deltas are offered in their chain order only; a gap (the reader no longer has an earlier delta) is left for
  // the next full traversal, never bridged.
  async function offerDelta(item, key, runKey, priority) {
    if (onlyRun || !Array.isArray(item.deltas) || !item.deltas.length) return null;
    const active = await db.prepare(`SELECT job_id FROM ingestion_job WHERE scope_key = ? AND state IN (${activeStates.map(() => '?').join(', ')}) LIMIT 1`)
      .bind(key, ...activeStates).first('job_id');
    if (active) return null;
    const published = new Set((await db.prepare("SELECT delta_id FROM delta_layer WHERE run_key = ? AND status = 'published'").bind(runKey).all())
      .results.map(row => row.delta_id));
    const seq = await db.prepare('SELECT published_seq FROM scope WHERE scope_key = ?').bind(key).first('published_seq');
    const tip = seq ? await db.prepare("SELECT delta_id FROM delta_layer WHERE run_key = ? AND seq = ? AND status = 'published'").bind(runKey, seq).first('delta_id') : null;
    const next = item.deltas.find(delta => (delta.prev ?? null) === tip && !published.has(delta.deltaId));
    if (!next) {
      if (item.deltas.some(delta => !published.has(delta.deltaId))) {
        log({ scope: key, outcome: 'delta_gap' });
        const gap = await db.prepare('SELECT delta_gap FROM scope WHERE scope_key=? AND published_run=?').bind(key,runKey).first('delta_gap');
        if (gap === 0) {
          const day = await budget();
          if (await reserve(day.day, 4)) await db.prepare(`UPDATE scope SET delta_gap=1 WHERE scope_key=? AND published_run=? AND published_seq=?
            AND delta_gap=0 AND EXISTS (SELECT 1 FROM approved_scope WHERE scope_key=? AND revoked_at IS NULL AND paused_at IS NULL AND (? IS NULL OR approved_by=?))
            AND (?=0 OR date('now')=?)`).bind(key,runKey,seq,key,owner,owner,Number(databaseClock),day.day).run();
        }
      }
      return null;
    }
    const exists = await db.prepare("SELECT job_id FROM ingestion_job WHERE kind = 'delta' AND delta_id = ?").bind(next.deltaId).first('job_id');
    if (exists) return null;
    const day = await budget();
    if (!await reserve(day.day, 16)) return null;
    const jobId = crypto.randomUUID();
    const w = item.watermark;
    await db.batch([
      db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS
        (SELECT 1 FROM approved_scope WHERE scope_key = ? AND revoked_at IS NULL AND (? IS NULL OR approved_by = ?))`).bind(key, owner, owner),
      db.prepare(`INSERT INTO ingestion_job (job_id, scope_key, kind, delta_id, operation_id, evidence_run, generation, head, pages, count, state, priority,
        created_at, updated_at, next_run_at) VALUES (?, ?, 'delta', ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
        .bind(jobId, key, next.deltaId, item.operationId, w.runId, w.generation, w.head ?? '', next.pages, next.count, priority, now(), now(), now()),
    ]);
    return jobId;
  }

  // Runs due jobs one unit at a time (a page, a publication, a reconciliation step) until the invocation's unit
  // allowance or the day's budget is used. Returns what it did.
  async function tick({ maxUnits = 5 } = {}) {
    const done = [];
    for (let units = 0; units < maxUnits;) {
      const ledger = await budget();
      // Give overdue work its oldest-due turn. Otherwise prefer primary, backup, then optional.
      const job = await db.prepare(`SELECT j.* FROM ingestion_job j JOIN approved_scope a ON a.scope_key = j.scope_key AND a.revoked_at IS NULL AND a.paused_at IS NULL
        WHERE (? IS NULL OR j.operation_id = ?) AND (? IS NULL OR j.kind='full') AND (? IS NULL OR (j.scope_key || '|' || j.evidence_run || '|' || j.generation || '|' || j.head) = ?)
        AND (? IS NULL OR a.approved_by = ?) AND (? IS NULL OR j.scope_key = ?) AND j.state IN (${runnableStates.map(() => '?').join(', ')}) AND j.next_run_at <= ? AND (j.runner IS NULL OR j.runner_until < ?)
        ORDER BY CASE WHEN j.next_run_at <= ? THEN j.next_run_at ELSE NULL END ASC NULLS LAST, CASE WHEN j.scope_key LIKE '%:primary:%' THEN 0 WHEN j.scope_key LIKE '%:backup:%' THEN 1 ELSE 2 END,
          j.priority DESC, j.next_run_at, j.created_at LIMIT 1`).bind(onlyOperation, onlyOperation, onlyRun, onlyRun, onlyRun, owner, owner, onlyScope, onlyScope, ...runnableStates, now(), now(), now() - maxBackoffMs).first();
      if (!job) break;
      if (ledger.exhausted || !await reserve(ledger.day, 32)) {
        await setState(job, 'waiting_quota', { reason: ledger.exhausted ? 'provider_quota' : 'daily_budget', nextRunAt: nextUtcMidnight(now()) });
        done.push({ jobId: job.job_id, state: 'waiting_quota' });
        break;
      }
      // Claim the job for this invocation (a second consumer skips it).
      const claimed = await db.prepare(`UPDATE ingestion_job SET runner = ?, runner_until = ?, state = CASE WHEN state = 'reconciling' THEN state ELSE 'running' END,
        updated_at = ?, version = version + 1 WHERE job_id = ? AND version = ? AND EXISTS (SELECT 1 FROM approved_scope a WHERE a.scope_key=ingestion_job.scope_key AND a.revoked_at IS NULL AND a.paused_at IS NULL AND (? IS NULL OR a.approved_by=?))`)
        .bind(writer, now() + 120_000, now(), job.job_id, job.version, owner, owner).run();
      if (claimed.meta.changes !== 1) break;
      units++;
      const metered = meteredDb(db);
      let estimated = 32;
      const allowUnit = async unit => {
        const cost = unitCost(unit);
        if (!await reserve(ledger.day, cost, claim)) return false;
        estimated += cost;
        return true;
      };
      const claim = { ...job, version: job.version + 1, runner: writer };
      // Checked inside each content transaction, including after an asynchronous evidence read.
      const jobFence = () => metered.db.prepare(`INSERT INTO lease_fence (ok) SELECT 0 WHERE NOT EXISTS
        (SELECT 1 FROM ingestion_job j JOIN approved_scope a USING (scope_key) WHERE j.job_id = ?
        AND j.version = ? AND j.runner = ? AND a.paused_at IS NULL AND a.revoked_at IS NULL AND (? IS NULL OR a.approved_by = ?) AND j.runner_until > ? AND ? = ? AND (? = 0 OR date('now') = ?))`)
        .bind(job.job_id, claim.version, writer, owner, owner, now(), ledger.day, utcDay(now()), Number(databaseClock), ledger.day);
      const pinnedEvidence = async (id, input) => {
        const response = await gateway.evidence(id, input);
        const mark = response?.watermark;
        if (mark && (mark.runId !== job.evidence_run || mark.generation !== job.generation || (mark.head ?? '') !== job.head)) return { stale: true };
        return response;
      };
      const pinnedDelta = async (id, deltaId, input) => {
        if (typeof gateway.delta !== 'function') return null;
        const response = await gateway.delta(id, deltaId, input);
        const base = response?.base;
        if (base && (base.runId !== job.evidence_run || base.generation !== job.generation || (base.head ?? '') !== job.head)) return { stale: true };
        return response;
      };
      const importer = collectionImporter({ db: metered.db, evidence: pinnedEvidence, deltaEvidence: pinnedDelta, access: gateway.access, now,
        writer: crypto.randomUUID(), jobFence, separatePhases: true, maxPagesPerCall: 1, maxReconcileSteps: 1, allowUnit });
      let result;
      try {
        const published = await metered.db.prepare('SELECT published_run FROM scope WHERE scope_key = ?').bind(job.scope_key).first('published_run');
        const expected = [job.scope_key, job.evidence_run, job.generation, job.head].join('|');
        result = job.kind === 'delta' ?
          await importer.applyDelta({ operationId: job.operation_id, deltaId: job.delta_id, scope: scopeOf(job.scope_key) }) :
          published === expected ?
            await importer.reconcileScope({ scope: scopeOf(job.scope_key) }) :
            await importer.importScope({ operationId: job.operation_id, scope: scopeOf(job.scope_key) });
      } catch (error) {
        result = providerQuota.test(String(error?.message)) ? { outcome: 'provider_quota' } :
          transient(error) ? { outcome: 'waiting', reason: 'connector' } : { outcome: 'error', reason: error?.code ?? 'error' };
      }
      await charge(ledger.day, estimated, metered.totals);
      await afterUnit(claim, result, metered.totals.reported ? metered.totals.rowsWritten : estimated);
      done.push({ jobId: job.job_id, outcome: result.outcome });
      if (result.outcome === 'provider_quota' || result.outcome === 'waiting_quota') break;
    }
    return done;
  }

  async function setState(job, state, { reason = null, result = null, nextRunAt = now(), attempts = job.attempts, rows = 0 } = {}) {
    await db.prepare(`UPDATE ingestion_job SET state = ?, reason = ?, result = coalesce(?, result), next_run_at = ?, attempts = ?,
      rows_written = rows_written + ?, runner = NULL, runner_until = NULL, updated_at = ?, version = version + 1
      WHERE job_id = ? AND version = ? AND runner IS ? AND (runner IS NULL OR runner_until > ?)
      AND EXISTS (SELECT 1 FROM approved_scope a WHERE a.scope_key = ingestion_job.scope_key AND a.revoked_at IS NULL
        AND (? IS NULL OR a.approved_by = ?))`)
      .bind(state, reason, result, nextRunAt, attempts, rows, now(), job.job_id, job.version, job.runner, now(), owner, owner).run();
  }

  async function afterUnit(job, result, rows) {
    const backoff = Math.min(maxBackoffMs, 30_000 * 2 ** job.attempts);
    if (result.quota) {
      return setState(job, 'waiting_quota', { reason: 'daily_budget', nextRunAt: nextUtcMidnight(now()), rows });
    }
    switch (result.outcome) {
      case 'in_progress': return setState(job, 'queued', { rows });
      case 'published':
      case 'replayed':
      case 'reconciling':
        if (result.reconcile === 'waiting_full') return setState(job, 'reconciling', { reason: 'waiting_full', nextRunAt: now() + 5 * 60_000, rows });
        return result.reconcile === 'done' || result.reconcile === null ?
          setState(job, 'completed', { result: result.outcome === 'replayed' ? 'already_published' : 'published', rows }) :
          setState(job, 'reconciling', { reason: result.reconcile, rows });
      case 'waiting_quota': return setState(job, job.state === 'reconciling' ? 'reconciling' : 'waiting_quota',
        { reason: 'daily_budget', nextRunAt: nextUtcMidnight(now()), rows });
      case 'provider_quota':
        await db.prepare('UPDATE budget_day SET exhausted_at = ? WHERE day = ?').bind(now(), utcDay(now())).run().catch(() => {});
        return setState(job, 'waiting_quota', { reason: 'provider_quota', nextRunAt: nextUtcMidnight(now()), rows });
      case 'waiting':
      case 'competing':
        return setState(job, 'waiting_connector', { reason: result.reason ?? result.outcome, nextRunAt: now() + backoff, attempts: job.attempts + 1, rows });
      case 'denied': return setState(job, 'interrupted', { reason: 'access_denied', nextRunAt: now() + maxBackoffMs, attempts: job.attempts + 1, rows });
      case 'needs_full':
        return setState(job, 'waiting_evidence', { reason: 'needs_full', result: 'needs_full', nextRunAt: now() + maxBackoffMs, rows });
      case 'stale':
        // A delta over another run, or one the reader no longer has, is never applied: it is closed. A delta
        // whose predecessor is not published yet waits for it.
        if (job.kind === 'delta' && result.reason !== 'chain') return setState(job, 'cancelled', { reason: result.reason ?? 'stale', result: 'superseded', rows });
        if (job.kind === 'delta') return setState(job, 'waiting_evidence', { reason: 'chain', nextRunAt: now() + 5 * 60_000, rows });
        return setState(job, 'waiting_evidence', { reason: result.reason ?? 'stale', result: 'stale', nextRunAt: now() + maxBackoffMs, rows });
      case 'superseded':
        return setState(job, 'waiting_evidence', { reason: result.reason ?? 'stale', result: 'stale', nextRunAt: now() + maxBackoffMs, rows });
      case 'not_indexed': return setState(job, 'failed', { result: 'not_indexed', rows });
      default: return setState(job, 'failed', { reason: result.reason ?? result.outcome, result: 'failed', rows });
    }
  }

  // Owner controls, compare-and-swapped on the job's version (a stale tab or a second click changes nothing).
  async function control(jobId, version, action) {
    const job = await db.prepare('SELECT * FROM ingestion_job WHERE job_id = ?').bind(jobId).first();
    if (!job) return { error: 'not_found' };
    if (job.version !== version || !jobActions(job).includes(action)) return { error: 'conflict' };
    const next = { pause: 'paused', resume: 'queued', cancel: 'cancelled', retry: 'queued' }[action];
    const changed = await db.prepare(`UPDATE ingestion_job SET state = CASE WHEN ? = 'cancel' AND EXISTS
      (SELECT 1 FROM scope WHERE scope_key = ingestion_job.scope_key AND published_run =
       ingestion_job.scope_key || '|' || evidence_run || '|' || generation || '|' || head AND history_run IS NOT published_run)
      THEN 'paused' ELSE ? END, reason = ?, attempts = CASE WHEN ? = 'retry' THEN 0 ELSE attempts END,
      next_run_at = ?, runner = NULL, runner_until = NULL, updated_at = ?, version = version + 1 WHERE job_id = ? AND version = ?`)
      .bind(action, next, action === 'pause' ? 'owner' : action === 'cancel' ? 'owner' : null, action, now(), now(), jobId, version).run();
    return changed.meta.changes === 1 ? { job: await jobSummary(jobId) } : { error: 'conflict' };
  }

  async function jobSummary(jobId) {
    const job = await db.prepare('SELECT * FROM ingestion_job WHERE job_id = ?').bind(jobId).first();
    if (!job) return null;
    const runKey = [job.scope_key, job.evidence_run, job.generation, job.head].join('|');
    const run = await db.prepare('SELECT pages_staged, rows_staged, status, reconcile_phase FROM import_run WHERE run_key = ?').bind(runKey).first();
    const ledger = await budget();
    const lastPublished = await db.prepare(`SELECT r.evidence_run, r.completed_at, r.expected_count, r.finished_at FROM scope s
      JOIN import_run r ON r.run_key = s.published_run WHERE s.scope_key = ?`).bind(job.scope_key).first();
    const layer = job.kind === 'delta' ? await db.prepare('SELECT pages_staged, rows_staged, status, seq FROM delta_layer WHERE delta_id = ?').bind(job.delta_id).first() : null;
    return { id: job.job_id, module: 'convergence', kind: 'ingestion', evidence: job.kind, ...(layer && { layer: { status: layer.status, seq: layer.seq } }),
      scope: scopeOf(job.scope_key), state: job.state,
      ...(job.reason && { reason: job.reason }), ...(job.result && { result: job.result }), version: job.version,
      pages: { staged: (layer ?? run)?.pages_staged ?? 0, expected: job.pages }, records: { staged: (layer ?? run)?.rows_staged ?? 0, expected: job.count },
      reconcile: run?.reconcile_phase ?? null, attempts: job.attempts, nextRunAt: job.next_run_at, updatedAt: job.updated_at,
      budget: { day: ledger.day, used: ledger.used, limit: ledger.limit, remainingEstimate: Math.max(0, ledger.remaining) },
      rowsWritten: job.rows_written,
      ...(lastPublished && { published: { evidenceRun: lastPublished.evidence_run, completedAt: lastPublished.completed_at,
        count: lastPublished.expected_count, publishedAt: lastPublished.finished_at } }),
      actions: jobActions(job) };
  }

  // Owner control of a whole scope (Operations Center): pause stops new units of every job of the scope; resume
  // lets them continue. Synchronizing and requesting a full traversal are reader actions (the reader owns the
  // Telegram reads); the index only ingests what the reader confirmed.
  async function scopeControl(scopeKey, action) {
    if (!['pause', 'resume'].includes(action)) return { error: 'invalid_request' };
    const update = db.prepare(`UPDATE approved_scope SET paused_at = ${action === 'pause' ? '?' : 'NULL'}
      WHERE scope_key = ? AND revoked_at IS NULL AND (? IS NULL OR approved_by = ?) AND paused_at IS ${action === 'pause' ? 'NULL' : 'NOT NULL'}`)
      .bind(...(action === 'pause' ? [now()] : []), scopeKey, owner, owner);
    const changed = action === 'pause' ? (await db.batch([update,
      db.prepare(`UPDATE ingestion_job SET version=version+1, runner=NULL, runner_until=NULL WHERE scope_key=? AND runner IS NOT NULL
        AND EXISTS (SELECT 1 FROM approved_scope WHERE scope_key=? AND paused_at IS NOT NULL AND revoked_at IS NULL AND (? IS NULL OR approved_by=?))`)
        .bind(scopeKey,scopeKey,owner,owner)]))[0] : await update.run();
    return changed.meta.changes === 1 ? { scope: scopeKey, paused: action === 'pause' } : { error: 'conflict' };
  }

  return { discover, tick, control, jobSummary, budget, scopeControl };
}

export function jobActions(job) {
  if (['queued', 'running', 'waiting_evidence', 'waiting_quota', 'waiting_connector', 'reconciling'].includes(job.state)) return ['pause', 'cancel'];
  if (['paused', 'interrupted'].includes(job.state)) return ['resume', 'cancel'];
  if (job.state === 'failed') return ['retry', 'cancel'];
  return [];
}
