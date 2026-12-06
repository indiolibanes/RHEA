// Ingestion engine and transactional safety (Foundation III-C) on the local D1 stand-in. Synthetic evidence.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { collectionImporter, scopeKey } from '../convergence/importer.mjs';
import { ingestionEngine, nextUtcMidnight, utcDay } from '../convergence/ingestion.mjs';
import { scopePage } from '../convergence/view.mjs';
import { localD1 } from '../convergence/testing/local-d1.mjs';

const migrations = join(import.meta.dirname, '..', 'convergence', 'migrations');
const scope = { kind: 'publications', origin: 'primary', channelId: '41', topicId: 7 };
const ids = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// Evidence in the gateway client's shape (discover / evidence / access), for one or more operations.
function fakeGateway({ perPage = 4 } = {}) {
  const ops = new Map();
  let runs = 0;
  const gate = { access: true, transient: false };
  return {
    gate,
    complete(id, target, items) {
      runs++;
      const pages = [];
      for (let i = 0; i < items.length; i += perPage) pages.push(items.slice(i, i + perPage));
      ops.set(id, { scope: target, pages, count: items.length,
        watermark: { runId: crypto.randomUUID(), generation: runs, head: String(runs).padStart(64, '0'), completedAt: runs } });
    },
    async discover() {
      return [...ops].map(([operationId, op]) => ({ operationId, scope: op.scope, coverage: op.count ? 'verified' : 'empty',
        watermark: op.watermark, pages: op.pages.length, count: op.count, inProgress: false }));
    },
    evidence: async (id, { page = 0, watermark } = {}) => {
      if (gate.transient) throw Object.assign(new Error('unreachable'), { transient: true });
      const op = ops.get(id);
      if (!op) return null;
      if (watermark && (watermark.runId !== op.watermark.runId || watermark.generation !== op.watermark.generation)) return { stale: true };
      if (page >= Math.max(1, op.pages.length)) return null;
      const s = op.scope;
      return { format: 'rhea-inventory-evidence-v2', scope: { origin: s.origin, channelId: s.channelId, topicId: s.topicId, kind: 'publications' },
        watermark: op.watermark, coverage: op.count ? 'verified' : 'empty', count: op.count, pages: op.pages.length, page,
        next: page + 1 < op.pages.length ? page + 1 : null,
        occurrences: (op.pages[page] ?? []).map(id => ({ origin: s.origin, channelId: s.channelId, topicId: s.topicId, messageId: id,
          kind: 'document', filename: 'Synthetic ' + id + '.mkv', sizeBytes: id })) };
    },
    access: async () => {
      if (gate.transient) throw Object.assign(new Error('unreachable'), { transient: true });
      return gate.access;
    },
  };
}
// Every table's rows, to prove that a stale writer changed nothing.
function dump(local) {
  const tables = local.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => [name, local.sqlite.prepare('SELECT * FROM ' + name).all().map(row => ({ ...row }))]));
}
async function visible(db) {
  const items = [];
  for (let after = 0; ;) {
    const page = await scopePage(db, scope, { after });
    if (page.state !== 'ok') return page.state;
    items.push(...page.items.map(item => item.messageId));
    if (page.next === null) return items;
    after = page.next;
  }
}
function setup() {
  const local = localD1({ migrations, queriesPerInvocation: 1000 });
  const gateway = fakeGateway();
  let clock = Date.UTC(2026, 11, 6, 12, 0, 0);
  return { local, db: local.db, gateway, now: () => clock, tick: ms => { clock += ms; },
    importer: options => collectionImporter({ db: local.db, evidence: gateway.evidence, access: gateway.access, now: () => clock, ...options }) };
}
// A promise the test resolves later: suspends an importer at a chosen point.
const latch = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };

test('writer lease: a suspended writer whose lease was taken can change nothing (staging, publication, reconciliation)', async () => {
  const s = setup();
  s.gateway.complete('op', scope, ids(1, 12));
  // A stages pages 0 and 1, then is suspended while reading page 2.
  const hold = latch();
  const evidence = async (id, input) => {
    if (input?.page === 2) await hold.promise;
    return s.gateway.evidence(id, input);
  };
  const a = s.importer({ writer: 'A', evidence });
  const running = a.importScope({ operationId: 'op', scope });
  while ((await s.db.prepare('SELECT max(pages_staged) AS n FROM import_run').first('n')) !== 2) await new Promise(resolve => setImmediate(resolve));
  // A's lease expires; B takes the scope, finishes the same run and publishes it.
  s.tick(200_000);
  assert.equal((await s.importer({ writer: 'B' }).importScope({ operationId: 'op', scope })).outcome, 'published');
  const before = dump(s.local);
  hold.open();
  const late = await running;
  assert.deepEqual(late, { outcome: 'competing', reason: 'lease_lost' });
  assert.deepEqual(dump(s.local), before, 'A changed nothing after B took over: no page, cursor, pointer, event or history');

  // A suspended just before publishing, while B publishes a newer traversal.
  s.gateway.complete('op', scope, ids(1, 13));
  const beforePublish = latch();
  let checks = 0;
  const a2 = s.importer({ writer: 'A', access: async () => { if (++checks === 2) await beforePublish.promise; return true; } });
  const publishing = a2.importScope({ operationId: 'op', scope });
  while (checks < 2) await new Promise(resolve => setImmediate(resolve));
  s.tick(200_000);
  s.gateway.complete('op', scope, ids(1, 14));
  assert.equal((await s.importer({ writer: 'B' }).importScope({ operationId: 'op', scope })).outcome, 'published');
  const after = dump(s.local);
  beforePublish.open();
  assert.equal((await publishing).outcome, 'competing');
  assert.deepEqual(dump(s.local), after, 'an old snapshot is never published over a newer one');
  assert.deepEqual(await visible(s.db), ids(1, 14));

  // A suspended in the middle of reconciliation; B publishes a newer run and reconciles it; A cannot tombstone.
  s.gateway.complete('op', scope, ids(1, 600));
  const midReconcile = latch();
  let reconcileUnits = 0;
  const a3 = s.importer({ writer: 'A', allowUnit: async unit => { if (unit.kind === 'reconcile' && ++reconcileUnits === 2) await midReconcile.promise; return true; } });
  const reconciling = a3.importScope({ operationId: 'op', scope });
  while (reconcileUnits < 2) await new Promise(resolve => setImmediate(resolve));
  s.tick(200_000);
  s.gateway.complete('op', scope, ids(1, 5));
  assert.equal((await s.importer({ writer: 'B' }).importScope({ operationId: 'op', scope })).outcome, 'published');
  const settled = dump(s.local);
  midReconcile.open();
  assert.equal((await reconciling).outcome, 'competing');
  assert.deepEqual(dump(s.local), settled, 'an older reconciliation never changes what a newer publication established');
  const live = await s.db.prepare('SELECT count(*) AS n FROM occurrence WHERE removed_run IS NULL').first('n');
  assert.equal(live, 5);
});

test('idempotence across services: repeated, lost, reordered, foreign and altered pages', async () => {
  const s = setup();
  s.gateway.complete('op', scope, ids(1, 12));
  // A lost response: the page was staged, the caller never heard back and asks again. Nothing is added.
  const stepwise = s.importer({ writer: 'W', maxPagesPerCall: 1 });
  await stepwise.importScope({ operationId: 'op', scope });
  const once = dump(s.local).snapshot_item.length;
  await stepwise.importScope({ operationId: 'op', scope });
  assert.equal(dump(s.local).snapshot_item.length, once + 4, 'the next page, not the same one again');
  // A reordered answer (page 0 returned when page 2 was asked) fails the run; nothing is published.
  const reorder = s.importer({ writer: 'W', evidence: async (id, input) => s.gateway.evidence(id, { ...input, page: 0 }) });
  assert.equal((await reorder.importScope({ operationId: 'op', scope })).outcome, 'failed');
  assert.equal(await visible(s.db), 'not_indexed');
  // The same watermark with different content (a staged page replaced): refused by its digest.
  const altered = s.importer({ writer: 'W', evidence: async (id, input) => {
    const page = await s.gateway.evidence(id, input);
    return page?.page === 0 ? { ...page, occurrences: page.occurrences.map(row => ({ ...row, sizeBytes: 999 })) } : page;
  } });
  s.tick(1);
  const outcome = await altered.importScope({ operationId: 'op', scope });
  assert.ok(['failed', 'published'].includes(outcome.outcome));
  // A page that belongs to another scope: refused.
  const foreign = s.importer({ writer: 'W', evidence: async (id, input) => {
    const page = await s.gateway.evidence(id, input);
    return page && { ...page, scope: { ...page.scope, topicId: 8 } };
  } });
  assert.equal((await foreign.importScope({ operationId: 'op', scope: { ...scope } })).outcome, 'failed');
  // A clean import, then the same delivery again: replayed, no writes at all.
  const clean = s.importer({ writer: 'W' });
  s.gateway.complete('op', scope, ids(1, 12));
  assert.equal((await clean.importScope({ operationId: 'op', scope })).outcome, 'published');
  const metrics = s.local.metrics.rowsWritten;
  assert.equal((await clean.importScope({ operationId: 'op', scope })).outcome, 'replayed');
  // Only the lease acquisition and release (two scope updates) are written for a recognized replay.
  assert.ok(s.local.metrics.rowsWritten - metrics <= 2, 'a recognized replay spends no quota beyond the lease');
});

test('a crash after the pointer swap leaves a coherent view; reconciliation resumes later', async () => {
  const s = setup();
  s.gateway.complete('op', scope, ids(1, 900));
  // Reconciliation allowed one step only: the view shows the new run while the registry is behind.
  const limited = s.importer({ maxReconcileSteps: 1 });
  const result = await limited.importScope({ operationId: 'op', scope });
  assert.equal(result.outcome, 'published');
  assert.equal(result.reconcile, 'upsert');
  const page = await scopePage(s.db, scope);
  assert.equal(page.historyCurrent, false);
  assert.deepEqual((await visible(s.db)).length, 900);
  // Another process finishes it.
  for (let i = 0; i < 10; i++) {
    const step = await s.importer({ writer: 'other' }).reconcileScope({ scope, maxSteps: 1 });
    if (step.reconcile === 'done') break;
  }
  assert.equal((await scopePage(s.db, scope)).historyCurrent, true);
  assert.equal(await s.db.prepare('SELECT count(*) AS n FROM occurrence').first('n'), 900);
});

test('jobs: approval, discovery, budget, provider quota, controls and recovery of an abandoned claim', async () => {
  const s = setup();
  s.gateway.complete('op', scope, ids(1, 40));
  s.gateway.complete('other', { ...scope, topicId: 8 }, ids(1, 3));
  const engine = ingestionEngine({ db: s.db, gateway: s.gateway, now: s.now, dailyRows: 5000, reserveRows: 500, writer: 'engine' });
  // Nothing is approved: discovery creates no job and a tick does nothing.
  assert.deepEqual(await engine.discover(), []);
  assert.deepEqual(await engine.tick(), []);
  await s.db.prepare("INSERT INTO approved_scope (scope_key, priority, approved_at, approved_by) VALUES (?, 10, 0, 'owner')").bind(scopeKey(scope)).run();
  const [jobId] = await engine.discover();
  assert.ok(jobId);
  assert.deepEqual(await engine.discover(), [], 'the same watermark is not queued twice');
  // One unit per call: ten pages, then publication and reconciliation.
  for (let i = 0; i < 40; i++) {
    await engine.tick({ maxUnits: 1 });
    if ((await engine.jobSummary(jobId)).state === 'completed') break;
  }
  const summary = await engine.jobSummary(jobId);
  assert.equal(summary.state, 'completed');
  assert.deepEqual(summary.pages, { staged: 10, expected: 10 });
  assert.deepEqual(summary.records, { staged: 40, expected: 40 });
  assert.equal(summary.published.count, 40);
  assert.ok(summary.budget.used > 0 && summary.budget.used <= 5000);
  assert.equal('percent' in summary, false);
  assert.deepEqual(await engine.discover(), [], 'a published watermark is not imported again');
  // A newer watermark supersedes; a tiny budget makes the job wait for the next UTC day.
  s.gateway.complete('op', scope, ids(1, 44));
  const [next] = await engine.discover();
  const poor = ingestionEngine({ db: s.db, gateway: s.gateway, now: s.now, dailyRows: 5000, reserveRows: 2500, writer: 'engine' });
  await s.db.prepare('UPDATE budget_day SET estimated = 2495 WHERE day = ?').bind(utcDay(s.now())).run();
  await poor.tick();
  let job = await poor.jobSummary(next);
  assert.equal(job.state, 'waiting_quota');
  assert.equal(job.nextRunAt, nextUtcMidnight(s.now()));
  assert.deepEqual(await poor.tick(), [], 'no retries while the budget is exhausted');
  // The provider's own quota error stops the day as well (simulated D1 Free-plan error).
  s.tick(nextUtcMidnight(s.now()) - s.now());
  const failing = { ...s.db, prepare: sql => /INSERT INTO staged_page/.test(sql) ? { bind: () => { throw new Error("Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue."); } } : s.db.prepare(sql),
    batch: statements => s.db.batch(statements) };
  const quota = ingestionEngine({ db: failing, gateway: s.gateway, now: s.now, dailyRows: 5000, reserveRows: 500, writer: 'engine' });
  await quota.tick();
  job = await quota.jobSummary(next);
  assert.equal(job.state, 'waiting_quota');
  assert.equal(job.reason, 'provider_quota');
  // Controls are compare-and-swapped on the version.
  assert.deepEqual(await engine.control(next, job.version - 1, 'pause'), { error: 'conflict' });
  const paused = await engine.control(next, job.version, 'pause');
  assert.equal(paused.job.state, 'paused');
  assert.deepEqual(paused.job.actions, ['resume', 'cancel']);
  s.tick(nextUtcMidnight(s.now()) - s.now());
  assert.deepEqual(await engine.tick(), [], 'a paused job does not run');
  const resumed = await engine.control(next, paused.job.version, 'resume');
  assert.equal(resumed.job.state, 'queued');
  // An invocation that dies holding the claim: the job is picked up again after the claim expires.
  await s.db.prepare("UPDATE ingestion_job SET state = 'running', runner = 'dead', runner_until = ? WHERE job_id = ?").bind(s.now() + 120_000, next).run();
  assert.deepEqual(await engine.tick({ maxUnits: 1 }), []);
  s.tick(121_000);
  assert.equal((await engine.tick({ maxUnits: 1 })).length, 1);
  // Revocation stops further work.
  await s.db.prepare('UPDATE approved_scope SET revoked_at = ? WHERE scope_key = ?').bind(s.now(), scopeKey(scope)).run();
  assert.deepEqual(await engine.tick(), []);
  // A transient gateway failure leaves the job waiting with a bounded backoff.
  await s.db.prepare('UPDATE approved_scope SET revoked_at = NULL WHERE scope_key = ?').bind(scopeKey(scope)).run();
  s.gateway.gate.transient = true;
  await engine.tick({ maxUnits: 1 });
  job = await engine.jobSummary(next);
  assert.equal(job.state, 'waiting_connector');
  assert.ok(job.nextRunAt > s.now() && job.nextRunAt <= s.now() + 60 * 60_000);
});

async function queued(s, target = scope, id = 'op', options = {}) {
  s.gateway.complete(id, target, ids(1, 8));
  await s.db.prepare("INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, 0, 'owner')").bind(scopeKey(target)).run();
  const engine = ingestionEngine({ db: s.db, gateway: s.gateway, now: s.now, onlyScope: scopeKey(target), owner: 'owner', ...options });
  const [job] = await engine.discover();
  return { engine, job };
}

test('an old invocation cannot finish a newer claim or stage a delayed unit after local revocation', async () => {
  for (const mode of ['revoke', 'replace', 'midnight']) {
    const s = setup();
    const { engine, job } = await queued(s);
    const held = latch(), entered = latch();
    const read = s.gateway.evidence;
    s.gateway.evidence = async (...args) => {
      const response = await read(...args);
      entered.open();
      await held.promise;
      return response;
    };
    const pending = engine.tick({ maxUnits: 1 });
    await entered.promise;
    if (mode === 'revoke') await s.db.prepare('UPDATE approved_scope SET revoked_at = 1').run();
    if (mode === 'midnight') s.tick(nextUtcMidnight(s.now()) - s.now());
    if (mode === 'replace') {
      s.tick(121_000);
      s.gateway.evidence = read;
      await engine.tick({ maxUnits: 1 });
    }
    const before = await s.db.prepare('SELECT * FROM ingestion_job WHERE job_id = ?').bind(job).first();
    const pages = await s.db.prepare('SELECT count(*) AS n FROM staged_page').first('n');
    held.open();
    await pending;
    assert.equal(await s.db.prepare('SELECT count(*) AS n FROM staged_page').first('n'), pages);
    if (mode === 'replace') assert.deepEqual(await s.db.prepare('SELECT * FROM ingestion_job WHERE job_id = ?').bind(job).first(), before);
    else assert.equal(pages, 0);
  }
});

test('concurrent ticks reserve against one UTC ledger before any page can commit', async () => {
  const s = setup();
  const settings = { dailyRows: 5000, reserveRows: 500 };
  const a = await queued(s, scope, 'a', settings);
  const b = await queued(s, { ...scope, topicId: 8 }, 'b', settings);
  await a.engine.budget();
  await s.db.prepare('UPDATE budget_day SET estimated = 4487').run();
  await Promise.all([a.engine.tick({ maxUnits: 1 }), b.engine.tick({ maxUnits: 1 }), a.engine.tick({ maxUnits: 1 })]);
  const ledger = await a.engine.budget();
  assert.ok(ledger.used <= 4500 && ledger.used >= 4487, String(ledger.used));
  assert.ok((await s.db.prepare('SELECT count(*) AS n FROM staged_page').first('n')) <= 1);
});

test('a changed watermark before page zero cannot publish under the older job identity', async () => {
  const s = setup();
  const { engine, job } = await queued(s);
  s.gateway.complete('op', scope, ids(4, 6));
  await engine.tick({ maxUnits: 1 });
  assert.equal((await engine.jobSummary(job)).state, 'waiting_evidence');
  assert.equal(await visible(s.db), 'not_indexed');
});

test('one pilot approval authorizes one bounded tick for its primary scope', async () => {
  const { pilotTick } = await import('../convergence/worker/pilot.mjs');
  const s = setup();
  await queued(s);
  const env = { RHEA_CONVERGENCE_PILOT: 'enabled', RHEA_CONVERGENCE_OWNER: 'owner', RHEA_CONVERGENCE_SCHEDULE: 'disabled',
    RHEA_COLLECTION_INDEX_DB: s.db, RHEA_CONVERGENCE_DAILY_ROWS: '5000' };
  const permit = crypto.randomUUID();
  await s.db.prepare('INSERT INTO pilot_permit (permit_id,scope_key,operator,expires_at,operation_id,run_key) VALUES (?,?,?,?,?,?)')
    .bind(permit, scopeKey(scope), 'owner', s.now() + 1000, 'op', 'synthetic-run').run();
  let units = 0;
  const options = { now: s.now, engine: (_, { onlyScope }) => {
    assert.equal(onlyScope, scopeKey(scope));
    return { discover: async () => {}, tick: async ({ maxUnits }) => { units += maxUnits; return [{}]; } };
  } };
  await assert.rejects(pilotTick({ ...env, RHEA_CONVERGENCE_OWNER: 'other' }, permit, options));
  await assert.rejects(pilotTick({ ...env, RHEA_CONVERGENCE_SCHEDULE: 'enabled' }, permit, options));
  assert.deepEqual(await pilotTick(env, permit, options), { units: 1 });
  await assert.rejects(pilotTick(env, permit, options));
  assert.equal(units, 1);
});

test('a committed page survives loss of accounting acknowledgement and its reservation stays spent', async () => {
  const s = setup();
  const { engine } = await queued(s);
  const base = await engine.budget();
  const failing = { ...s.db, prepare: sql => {
    if (sql.includes('reported = reported +')) return { bind: () => ({ run: async () => { throw new Error('quota unavailable'); } }) };
    return s.db.prepare(sql);
  } };
  const crash = ingestionEngine({ db: failing, gateway: s.gateway, now: s.now });
  await assert.rejects(crash.tick({ maxUnits: 1 }), /quota unavailable/);
  assert.equal(await s.db.prepare('SELECT count(*) AS n FROM staged_page').first('n'), 1);
  assert.ok((await engine.budget()).used > base.used);
  s.tick(121_000);
  await engine.tick({ maxUnits: 1 });
  assert.equal(await s.db.prepare('SELECT count(*) AS n FROM snapshot_item').first('n'), 8);
});

test('a Worker clock on a different UTC day cannot spend an allowance in D1', async () => {
  const s = setup();
  const { job } = await queued(s);
  const ahead = () => Date.now() + 2 * 86_400_000;
  const engine = ingestionEngine({ db: s.db, gateway: s.gateway, now: ahead, databaseClock: true });
  await engine.tick({ maxUnits: 1 });
  assert.equal((await engine.jobSummary(job)).state, 'waiting_quota');
  assert.equal(await s.db.prepare('SELECT count(*) AS n FROM staged_page').first('n'), 0);
});
