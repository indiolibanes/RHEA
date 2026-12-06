// Benchmark: one synthetic topic inventory with the v1 reader (frozen fixture) or the v2 reader, measured at the
// application level. Usage: node testing/inventory-benchmark.mjs <v1|v2|migrate> <rows> [captionBytes=300]
// Rows: 60 per page (forumPageSize), descending IDs, 90-byte filenames. Prints one JSON line.
// "Bytes written" counts bytes handed to writeFile on files the reader creates (ciphertext and temporary files);
// syncs count fsync calls on files and directories. Device-level I/O (journal, metadata) is not measured.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const counters = { bytes: 0, files: 0, fileSyncs: 0, dirSyncs: 0, byKind: {} };
const kindOf = path => {
  const name = String(path).split('/').pop().replace(/^\./, '').replace(/\.enc\.[a-f0-9]{16}$/, '.enc');
  return name === 'root.enc' ? 'root' : /^[a-f0-9-]{36}\.enc$/.test(name) ? 'v1_record' :
    ({ p: 'segment', m: 'manifest', k: 'checkpoint' }[/^([pmk])\d{6}\.enc$/.exec(name)?.[1]] ?? 'other');
};
const originalOpen = fs.promises.open;
fs.promises.open = async function open(path, flags, mode) {
  const handle = await originalOpen.call(this, path, flags, mode);
  if (flags === 'wx') {
    const kind = kindOf(path);
    const writeFile = handle.writeFile.bind(handle);
    handle.writeFile = async data => {
      counters.bytes += data.length;
      counters.files++;
      counters.byKind[kind] = (counters.byKind[kind] ?? { files: 0, bytes: 0 });
      counters.byKind[kind].files++;
      counters.byKind[kind].bytes += data.length;
      return writeFile(data);
    };
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { counters.fileSyncs++; return sync(); };
  } else if (flags === 'r') {
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { counters.dirSyncs++; return sync(); };
  }
  return handle;
};
syncBuiltinESMExports();

const [engine, rowsArg, captionArg] = process.argv.slice(2);
const total = Number(rowsArg);
const captionBytes = Number(captionArg ?? 300);
const { inventoryOperations: v2 } = await import('../inventory-operations.mjs');
const { inventoryOperations: v1 } = await import('./inventory-operations-v1.mjs');
const { forumPageSize } = await import('../../src/rhea/library/forum-contract.mjs');

const folder = await mkdtemp(join(tmpdir(), 'rhea-bench-'));
const config = { file: join(folder, 'session.enc'), encryptionKey: Buffer.alloc(32, 5), actor: 'bench', ownerId: '1',
  key: 'k'.repeat(43), forum: { channelId: '41' } };
const cursorAt = offset => 'o' + offset + '.' + 'A'.repeat(43);
const gaps = [];
let returnedAt;
// `failAfter`: in the phases benchmark, reads after this many in the current phase answer `disconnected`.
let failAfter = Infinity;
let phaseReads = 0;
const read = async (_operation, { cursor }) => {
  if (returnedAt) gaps.push(performance.now() - returnedAt);
  if (++phaseReads > failAfter) return { state: 'disconnected' };
  const offset = cursor ? Number(/^o(\d+)/.exec(cursor)[1]) : 0;
  const top = total - offset;
  const ids = Array.from({ length: Math.min(forumPageSize, top) }, (_, i) => top - i);
  const next = offset + ids.length < total ? cursorAt(offset + ids.length) : null;
  const page = { state: 'forum_page', forum: { channelId: '41', topicId: 7, next, posts: ids.map(id => ({ id: 1000 + id, kind: 'document',
    caption: 'C'.repeat(captionBytes),
    // 90 bytes.
    filename: ('[Synthetic] Series Name - ' + String(id).padStart(5, '0') + ' [1080p][ABCDEF12]').padEnd(86, '_') + '.mkv',
    heading: 'Synthetic Series', declaredSize: '1.4 GB', sizeBytes: 1_400_000_000 })) } };
  returnedAt = performance.now();
  return page;
};
async function call(instance, query, body) {
  const url = new URL('http://bench.test/v1/operations');
  if (query) url.search = new URLSearchParams(query);
  const response = await instance.handle(new Request(url, body ? { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined), url);
  return { status: response.status, ...await response.json() };
}
async function du(path) {
  let sum = 0;
  for (const entry of await readdir(path, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (entry.isFile()) sum += (await stat(join(entry.parentPath, entry.name)).catch(() => ({ size: 0 }))).size;
  }
  return sum;
}
let peak = 0;
const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
const store = join(folder, 'inventory-operations-v1');
const id = '11111111-2222-4333-8444-555555555555';

// Migration of v1 records is authorized explicitly for the benchmark (it is off by default).
const options = { minDelay: 1, migration: 'all' };
async function run(factory) {
  const instance = factory(config, read, options);
  const started = performance.now();
  await call(instance, null, { action: 'start', origin: 'primary', topicId: 7, key: id });
  let row;
  do {
    await new Promise(resolve => setTimeout(resolve, 20));
    row = (await call(instance, { id })).operation;
  } while (!['completed', 'partial', 'failed'].includes(row.state));
  const seconds = (performance.now() - started) / 1000;
  await instance.stop();
  return { row, seconds };
}
async function reopen(factory) {
  const instance = factory(config, read, options);
  let started = performance.now();
  const row = (await call(instance, { id })).operation;
  const openMs = performance.now() - started;
  started = performance.now();
  await call(instance, { id, runId: row.runId, page: '0' });
  const firstPageMs = performance.now() - started;
  started = performance.now();
  await call(instance, { id, runId: row.runId, page: String(row.pages - 1) });
  const lastPageMs = performance.now() - started;
  await instance.stop();
  return { openMs, firstPageMs, lastPageMs, row };
}
const sorted = gaps => gaps.toSorted((a, b) => a - b);
const percentile = (list, p) => list.length ? +sorted(list)[Math.min(list.length - 1, Math.floor(p * list.length))].toFixed(2) : null;
const round = (value, digits = 1) => +value.toFixed(digits);

// Peak bytes on disk while a phase runs (sampled every 25 ms; a lower bound of the true peak).
function diskPeak() {
  let max = 0;
  let stopped = false;
  const loop = (async () => { while (!stopped) { max = Math.max(max, await du(store)); await new Promise(r => setTimeout(r, 25)); } })();
  return async () => { stopped = true; await loop; return Math.max(max, await du(store)); };
}
const resetCounters = () => Object.assign(counters, { bytes: 0, files: 0, fileSyncs: 0, dirSyncs: 0, byKind: {} });

let result;
if (engine === 'phases') {
  // Initial inventory, a retry that reuses the confirmed generation, a retry stopped halfway, and a retry that
  // consolidates baseline and candidate before reading again. Bytes, syncs, time, RSS and disk peak per phase.
  const phases = {};
  const measure = async (name, body) => {
    resetCounters();
    peak = 0;
    phaseReads = 0;
    const stopDisk = diskPeak();
    const started = performance.now();
    const row = await body();
    phases[name] = { state: row.state, processed: row.processed, pages: row.pages, writtenBytes: counters.bytes,
      files: counters.files, syncs: counters.fileSyncs + counters.dirSyncs, seconds: round((performance.now() - started) / 1000, 2),
      peakRssMiB: Math.round(peak / 1048576), peakDiskBytes: await stopDisk(), retainedBytes: await du(store) };
  };
  const instance = v2(config, read, options);
  const until = async states => {
    for (;;) {
      const row = (await call(instance, { id })).operation;
      if (states.includes(row.state)) return row;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await measure('initial', async () => {
    await call(instance, null, { action: 'start', origin: 'primary', topicId: 7, key: id });
    return until(['completed', 'partial']);
  });
  const retry = async () => {
    const row = (await call(instance, { id })).operation;
    const reply = await call(instance, null, { id, runId: row.runId, action: 'retry' });
    // A refusal (capacity) is a result: the confirmed inventory stays as it was.
    if (reply.status !== 200) return { ...(await call(instance, { id })).operation, state: 'refused:' + reply.error };
    return until(['completed', 'partial']);
  };
  await measure('retryPinned', retry);
  failAfter = Math.ceil(total / forumPageSize / 2);
  await measure('retryHalf', retry);
  failAfter = Infinity;
  await measure('retryConsolidating', retry);
  const row = (await call(instance, { id })).operation;
  const middle = Math.floor(row.pages / 2);
  let started = performance.now();
  await call(instance, { id, runId: row.runId, page: String(middle) });
  const middlePageMs = performance.now() - started;
  await instance.stop();
  started = performance.now();
  const opened = await reopen(v2);
  result = { engine, rows: total, captionBytes, phases, middlePageMs: round(middlePageMs, 2),
    recovery: { reopenMs: round(opened.openMs, 2), firstPageMs: round(opened.firstPageMs, 2), lastPageMs: round(opened.lastPageMs, 2) } };
} else if (engine === 'migrate') {
  // A v1 inventory, then the v2 reader starting on the same volume.
  const seeded = await run(v1);
  const before = { ...counters, byKind: undefined };
  Object.assign(counters, { bytes: 0, files: 0, fileSyncs: 0, dirSyncs: 0, byKind: {} });
  const v1Bytes = await du(store);
  const stopDisk = diskPeak();
  peak = 0;
  const started = performance.now();
  const opened = await reopen(v2);
  const migrationMs = performance.now() - started;
  const peakDiskBytes = await stopDisk();
  result = { engine, rows: total, captionBytes, v1State: seeded.row.state, v1Committed: seeded.row.processed, v1Bytes,
    migrationWrittenBytes: counters.bytes, migrationFiles: counters.files, migrationSyncs: counters.fileSyncs + counters.dirSyncs,
    migrationMs: round(migrationMs), afterMigrationBytes: await du(store), peakDiskBytes, status: opened.row.storage?.status,
    peakRssMiB: Math.round(peak / 1048576), v1WrittenBytes: before.bytes };
} else {
  const { row, seconds } = await run(engine === 'v1' ? v1 : v2);
  const written = { ...counters };
  const opened = await reopen(engine === 'v1' ? v1 : v2);
  result = { engine, rows: total, captionBytes, state: row.state, reason: row.reason ?? null, committedRows: row.processed,
    pages: row.pages, retainedBytes: await du(store), writtenBytes: written.bytes, files: written.files,
    fileSyncs: written.fileSyncs, dirSyncs: written.dirSyncs, byKind: written.byKind,
    amplification: round(written.bytes / Math.max(1, await du(store)), 2), seconds: round(seconds, 2),
    perPageOverheadMs: { p50: percentile(gaps, 0.5), p95: percentile(gaps, 0.95), max: percentile(gaps, 1) },
    peakRssMiB: Math.round(peak / 1048576), reopenMs: round(opened.openMs, 2), firstPageMs: round(opened.firstPageMs, 2),
    lastPageMs: round(opened.lastPageMs, 2) };
}
clearInterval(sampler);
console.log(JSON.stringify(result));
await rm(folder, { recursive: true, force: true });
