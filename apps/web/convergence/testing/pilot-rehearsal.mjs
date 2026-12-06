// Synthetic pilot rehearsal, recorded for replay on the remote pilot database (Foundation III-E).
//
// Runs the pilot flow end to end in one process with the real code paths: a synthetic reader (the II-E engine),
// the real Secure Evidence Gateway (HMAC, nonces, approved scopes, owner tag; Cloudflare Access is not part of a
// local run), the real gateway client, the real PilotOperator tick (`pilotTick`) with single-use permits, the
// ingestion engine and the importer, against the local D1 stand-in. Every successful D1 call is recorded with
// its bound values inlined, grouped by step, so the same statements can be executed in the same order on the
// remote pilot database and the resulting state compared there.
//
// Usage: node convergence/testing/pilot-rehearsal.mjs <output-directory>
// Writes steps.json (the statements per step), manifest-a.json, manifest-b.json (expected rows, built from the
// dataset definition, not from the importer) and local.json (the local outcome of each step). Synthetic only:
// artificial channel, topic, message IDs, names and sizes.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { evidenceGateway, evidenceGatewayConfig } from '../../telegram-mtproto/evidence-gateway.mjs';
import { inventoryOperations } from '../../telegram-mtproto/inventory-operations.mjs';
import { engineFromEnv } from '../worker/index.mjs';
import { pilotTick } from '../worker/pilot.mjs';
import { localD1 } from './local-d1.mjs';

const out = process.argv[2];
if (!out) throw new Error('Usage: pilot-rehearsal.mjs <output-directory>');
await mkdir(out, { recursive: true });

// ---- Synthetic dataset (artificial identities only) -------------------------------------------------------
const channelId = '999000001';
const topicId = 7;
const owner = 'pilot-owner@example.invalid';
const versions = ['v1', 'v2'];
const datasetA = Array.from({ length: Number(process.env.PILOT_SIZE ?? 72) }, (_, i) => {
  const id = 5000 + i * 2;
  return { id, filename: `[Pilot] Synthetic Series ${String(Math.floor(i / 12) + 1).padStart(2, '0')} - E${String(i % 12 + 1).padStart(2, '0')} ${versions[i % 2]} [1080p].mkv`,
    sizeBytes: 700_000_000 + i * 1_013, ...(i % 30 === 0 && { albumId: 'album-' + (i / 30) }) };
});
// State B: every 18th removed, every 11th renamed and resized, 8 added (still at most 200).
const removed = new Set(datasetA.filter((_, i) => i % 18 === 5).map(row => row.id));
const datasetB = [
  ...datasetA.filter(row => !removed.has(row.id)).map((row, i) => i % 11 === 3 ?
    { ...row, filename: row.filename.replace('[1080p]', '[1080p][fixed]'), sizeBytes: row.sizeBytes + 7 } : row),
  ...Array.from({ length: 8 }, (_, i) => ({ id: 9000 + i, filename: `[Pilot] Synthetic Extra ${i + 1} [720p].mkv`, sizeBytes: 300_000_000 + i })),
];
const manifest = rows => rows.map(row => ({ messageId: 1000 + row.id, kind: 'document', filename: row.filename, sizeBytes: row.sizeBytes,
  ...(row.albumId && { albumId: row.albumId }) })).sort((a, b) => a.messageId - b.messageId);
await writeFile(join(out, 'manifest-a.json'), JSON.stringify(manifest(datasetA)));
await writeFile(join(out, 'manifest-b.json'), JSON.stringify(manifest(datasetB)));

// ---- Synthetic reader and the real gateway ----------------------------------------------------------------
const folder = await mkdtemp(join(tmpdir(), 'rhea-pilot-'));
let current = datasetA;
let blocked = false;
const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);
const reader = inventoryOperations({ file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 9), actor: owner, ownerId: '900',
  forum: { channelId } }, async (_operation, input) => {
  const offset = input.cursor ? Number(/^o(\d+)\./.exec(input.cursor)[1]) : 0;
  if (blocked && offset > 0) return { state: 'not_allowed' };
  const rows = [...current].sort((a, b) => b.id - a.id).slice(offset, offset + 60);
  return { state: 'forum_page', forum: { channelId, topicId, next: offset + rows.length < current.length ? cursorAt(offset + rows.length) : null,
    posts: rows.map(row => ({ id: 1000 + row.id, kind: 'document', filename: row.filename, sizeBytes: row.sizeBytes, ...(row.albumId && { albumId: row.albumId }) })) } };
}, { minDelay: 0 });
const call = async (query, body) => {
  const url = new URL('http://reader.test/v1/operations');
  if (query) url.search = new URLSearchParams(query);
  return (await reader.handle(new Request(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined), url)).json();
};
const until = async id => {
  for (;;) {
    const { operation } = await call({ id });
    if (['completed', 'partial', 'failed'].includes(operation.state)) return operation;
    await delay(5);
  }
};
const key = 'P'.repeat(10) + 'pilot'.repeat(6) + 'Q'.repeat(3);
const scopeKey = `publications:primary:${channelId}:${topicId}`;
// The gateway refuses requests during its first minute (nonce cache warm-up); start its clock a minute back.
let gatewayShift = -61_000;
const gateway = evidenceGateway({ now: () => Date.now() + gatewayShift, config: { ...evidenceGatewayConfig({ RHEA_EVIDENCE_GATEWAY_KEY: key, RHEA_EVIDENCE_SCOPES: scopeKey },
  { connectorKey: 'C'.repeat(43), forum: { channelId } }), ownerTag: (await import('node:crypto')).createHash('sha256').update('rhea-evidence-owner:' + owner).digest('hex') },
maintenance: reader.maintenance, checkAccess: async () => 'connected' });
gatewayShift = 0;
const transport = async (target, init) => {
  const url = new URL(target);
  if (url.origin !== 'https://pilot-reader.invalid') throw new Error('unexpected origin');
  return gateway.handle(new Request(url, init), url);
};

// ---- Recording D1 ------------------------------------------------------------------------------------------
const local = localD1({ migrations: join(import.meta.dirname, '..', 'migrations'), queriesPerInvocation: 1e9 });
const literal = value => value === null || value === undefined ? 'NULL' : typeof value === 'number' ? String(value) :
  typeof value === 'bigint' ? String(value) : "'" + String(value).replaceAll("'", "''") + "'";
function inline(sql, params) {
  let index = 0;
  let quoted = false;
  let text = '';
  for (const char of sql) {
    if (char === "'") quoted = !quoted;
    if (char === '?' && !quoted) text += literal(params[index++]);
    else text += char;
  }
  if (index !== params.length) throw new Error('parameter count mismatch');
  return text;
}
const steps = [];
let step = null;
const record = statements => step.statements.push(...statements.map(item => inline(item.sql, item.params)));
const wrap = statement => ({
  inner: statement,
  sql: statement.sql,
  params: statement.params,
  bind: (...values) => wrap(statement.bind(...values)),
  async first(column) { const result = await statement.first(column); record([statement]); return result; },
  async all() { const result = await statement.all(); record([statement]); return result; },
  async raw() { const result = await statement.raw(); record([statement]); return result; },
  async run() { const result = await statement.run(); record([statement]); return result; },
});
const db = {
  prepare: sql => wrap(local.db.prepare(sql)),
  batch: async statements => { const results = await local.db.batch(statements.map(item => item.inner)); record(statements.map(item => item.inner)); return results; },
};
const results = [];
const begin = label => { step = { label, statements: [] }; steps.push(step); };
const note = (label, value) => results.push({ step: label, ...value });

// ---- Pilot flow -------------------------------------------------------------------------------------------
const env = { RHEA_COLLECTION_INDEX_DB: db, RHEA_CONVERGENCE_PILOT: 'enabled', RHEA_CONVERGENCE_SCHEDULE: 'disabled', RHEA_CONVERGENCE_DAILY_ROWS: '5000',
  RHEA_CONVERGENCE_OWNER: owner, RHEA_EVIDENCE_GATEWAY_ORIGIN: 'https://pilot-reader.invalid', RHEA_EVIDENCE_GATEWAY_KEY: key,
  RHEA_EVIDENCE_ACCESS_CLIENT_ID: 'pilot-client.access', RHEA_EVIDENCE_ACCESS_CLIENT_SECRET: 'pilot-secret' };
const engine = (e, options) => engineFromEnv(e, { ...options, fetcher: transport });
const operator = async (operationId, watermark) => {
  const permit = crypto.randomUUID();
  const runKey = [scopeKey, watermark.runId, watermark.generation, watermark.head ?? ''].join('|');
  await db.prepare('INSERT INTO pilot_permit (permit_id, scope_key, operator, operation_id, run_key, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(permit, scopeKey, owner, operationId, runKey, Date.now() + 300_000).run();
  return permit;
};
const watermarkOf = async id => (await reader.maintenance.evidenceIndex(() => true)).find(item => item.operationId === id).watermark;
async function ticksUntilDone(label, operationId) {
  for (let n = 1; n <= 40; n++) {
    begin(label + ' tick ' + n);
    const permit = await operator(operationId, await watermarkOf(operationId));
    const outcome = await pilotTick(env, permit, { engine });
    const job = await local.db.prepare('SELECT state, reason FROM ingestion_job ORDER BY created_at DESC LIMIT 1').first();
    note(step.label, { units: outcome.units, job: job?.state, reason: job?.reason ?? null });
    if (!outcome.units || ['completed', 'failed', 'cancelled'].includes(job?.state)) return job;
  }
  throw new Error('no completion');
}

begin('A approve scope');
await db.prepare('INSERT INTO approved_scope (scope_key, approved_at, approved_by) VALUES (?, ?, ?)').bind(scopeKey, Date.now(), owner).run();
const { operation } = await call(null, { action: 'start', origin: 'primary', topicId, key: crypto.randomUUID() });
const a = await until(operation.id);
note('A traversal', { state: a.state, processed: a.processed, pages: a.pages });
const jobA = await ticksUntilDone('A', operation.id);
note('A result', { job: jobA.state });

// Single-use permit: the same permit cannot run a second tick.
begin('permit reuse');
const reused = await operator(operation.id, await watermarkOf(operation.id));
await pilotTick(env, reused, { engine });
let refused = false;
try { await pilotTick(env, reused, { engine }); } catch { refused = true; }
note('permit reuse', { secondUseRefused: refused });

// Replay of the published watermark: a fresh permit for the same run finds nothing to do.
begin('A replay');
const replayPermit = await operator(operation.id, await watermarkOf(operation.id));
const replay = await pilotTick(env, replayPermit, { engine });
note('A replay', { units: replay.units });

// State B: a complete second traversal with removals, changes and additions.
current = datasetB;
await call(null, { id: a.id, runId: a.runId, action: 'retry' });
const b = await until(a.id);
note('B traversal', { state: b.state, processed: b.processed, pages: b.pages });
const jobB = await ticksUntilDone('B', a.id);
note('B result', { job: jobB.state });

// State C: a partial traversal (the forum becomes unreadable after the first page). No evidence, no tombstones.
blocked = true;
await call(null, { id: b.id, runId: b.runId, action: 'retry' });
const c = await until(b.id);
note('C traversal', { state: c.state, reason: c.reason ?? null, processed: c.processed });
begin('C tick');
const cPermit = await operator(b.id, await watermarkOf(b.id));
const cOutcome = await pilotTick(env, cPermit, { engine });
note('C tick', { units: cOutcome.units });

await writeFile(join(out, 'steps.json'), JSON.stringify(steps.map(item => ({ label: item.label, statements: item.statements }))));
await writeFile(join(out, 'local.json'), JSON.stringify({ results, published: local.sqlite.prepare('SELECT published_run, history_run FROM scope').all(),
  counts: Object.fromEntries(['snapshot_item', 'occurrence', 'item_history', 'import_run', 'ingestion_job', 'pilot_permit', 'staged_page']
    .map(table => [table, local.sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n])) }, null, 1));
console.log(JSON.stringify({ steps: steps.length, statements: steps.reduce((sum, item) => sum + item.statements.length, 0), results }, null, 1));
await reader.stop();
await rm(folder, { recursive: true, force: true });
