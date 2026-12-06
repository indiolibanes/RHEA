import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { boundedTelegramJson } from '../src/rhea/library/telegram-contract.mjs';
import { forumResponse } from '../src/rhea/library/forum-contract.mjs';
import { activeStates, operationCommand, operationId, operationQuery, operationReply } from '../src/rhea/operations/contract.mjs';
import { actionsFor, generationsOfV1, legacyStore, projectedV1, rowsOf, summaryV1, v1Limits } from './inventory-legacy.mjs';
import { accountBytes, checkpointEvery, digestOf, ensureDirectory, generationDir, heldGenerations, IntegrityError, maxRootBytes,
  maxSegmentBytes, openGeneration, operationFiles, removeTemporaries } from './inventory-store-v2.mjs';

// Limits for the segmented store (v2). The Railway volume is 128 MB and also holds the session; these keep the
// inventory below half of it and always leave free space for root and state transitions. See
// docs/foundation-ii-e.md for the measurements they come from.
export const inventoryLimits = {
  records: 96,
  pages: 2048,
  operationBytes: 32 * 1024 * 1024,
  storeBytes: 64 * 1024 * 1024,
  reserveBytes: 8 * 1024 * 1024,
  // Incremental reads (Foundation III-F): pages one delta may read before the gap is treated as too large for a
  // delta (a full traversal is needed), completed deltas kept per operation, and older posts re-read past the
  // frontier to catch recent edits.
  deltaPages: 64,
  deltas: 8,
  deltaOverlap: 20,
};
const transient = new Set(['busy', 'rate_limited', 'unavailable']);
const blocked = new Set(['disconnected', 'expired', 'not_allowed', 'forum_disabled']);
const reconciliation = new Set(['forum_cursor_invalid', 'forum_changed']);
const syncWaiting = new Set(['queued', 'waiting_connector', 'waiting_telegram']);
const watermarkOf = gen => ({ runId: gen.complete.runId, generation: gen.generation, head: gen.head, completedAt: gen.complete.at });
const sameBase = (a, b) => Boolean(a && b && a.runId === b.runId && a.generation === b.generation && a.head === b.head);
const scopeFor = ({ origin, topicId }) => origin + ':' + (topicId ?? 'topics');
// The physical scope every segment is sealed for: channel, origin and topic.
const physicalScope = root => root.scopeId + ':' + root.origin + ':' + (root.topicId ?? 'topics');
const elapsedStates = new Set(['running', 'cancelling']);
const error = (code, status) => operationReply({ error: code }, status);
const reasonOf = failure => failure?.rheaReason ?? (failure instanceof SyntaxError ? 'format' :
  failure?.message === 'Invalid session envelope.' ? 'envelope' : /authenticate/.test(failure?.message ?? '') ? 'authentication' : 'io');
const emptyGeneration = (generation, runId) => ({ generation, runId, pages: 0, rows: 0, empty: 0, bytes: 0, head: null, checkpoints: [] });
const displayPages = root => (root.baseline?.pages ?? 0) + (root.candidate?.pages ?? 0);
const live = root => [root.baseline, root.candidate].filter(Boolean);

function summary(entry) {
  const { root } = entry;
  const { id, runId, origin, topicId, state, coverage, version, createdAt, updatedAt, waitUntil, reason } = root;
  const writable = entry.status === 'ok';
  const processed = root.pinned ? root.baseline.rows : root.baseline ? root.union : root.candidate?.rows ?? 0;
  return { id, runId, module: 'telegram', kind: 'inventory', origin, topicId, state, coverage,
    ...(root.prior && { prior: root.prior }),
    processed, pages: displayPages(root), version, createdAt, updatedAt, waitUntil, reason,
    actions: writable ? actionsFor(state, reason) : [],
    view: viewOf(root),
    storage: { status: entry.status, format: entry.legacy ? 1 : 2,
      ...(root.baseline && { baseline: root.baseline.generation, confirmed: Boolean(root.pinned) }),
      ...(root.candidate && { candidate: root.candidate.generation }) } };
}
// The generations a page index refers to. Indexes are stable while the view is unchanged; appending pages to
// the candidate keeps it, a completion, reconciliation or retry changes it.
const viewOf = root => (root.baseline ? 'b' + root.baseline.generation : '') + (root.candidate ? 'c' + root.candidate.generation : '') || 'none';

// Which v1 records this reader may convert to v2: none unless authorized. `RHEA_INVENTORY_MIGRATION` is unset or
// `off` (default), `all`, or a comma-separated list of operation UUIDs. Anything else is treated as `off`.
export function migrationPolicy(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'off') return { mode: 'off', allows: () => false };
  if (text === 'all') return { mode: 'all', allows: () => true };
  const ids = text.split(',').map(item => item.trim());
  if (ids.every(item => operationId(item))) return { mode: 'listed', ids, allows: id => ids.includes(id) };
  console.warn('[rhea-telegram] inventory migration setting not understood; migration stays off');
  return { mode: 'off', invalid: true, allows: () => false };
}

// Autonomous incremental reads (Foundation III-F). `RHEA_INVENTORY_SYNC` is unset or `off` (default: nothing is
// read unless the operator asks), or `every:<hours>h` (1-168): a completed publications traversal of a scope the
// gateway approves is read incrementally once per interval, and traversed in full again after `fullEvery`.
export function syncPolicy(value, { fullEveryMs = 7 * 24 * 3_600_000 } = {}) {
  const text = String(value ?? '').trim();
  const match = /^every:([1-9][0-9]{0,2})h$/.exec(text);
  if (!match || Number(match[1]) > 168) {
    if (text && text !== 'off') console.warn('[rhea-telegram] inventory sync setting not understood; sync stays off');
    return { mode: 'off', intervalMs: null, fullEveryMs: null };
  }
  return { mode: 'enabled', intervalMs: Number(match[1]) * 3_600_000, fullEveryMs };
}

export function inventoryOperations(config, readPage, { now = Date.now, minDelay = 200, limits: overrides,
  failpoint = async () => {}, freeBytes, migration = process.env.RHEA_INVENTORY_MIGRATION,
  sync: syncSetting = process.env.RHEA_INVENTORY_SYNC, syncScopes = () => false } = {}) {
  const limits = { ...inventoryLimits, ...overrides };
  const policy = migrationPolicy(migration);
  const autoSync = syncPolicy(syncSetting);
  const dir = join(dirname(config.file), 'inventory-operations-v1');
  const base = join(dir, 'v2');
  const filesOf = id => operationFiles(config, base, id);
  const available = freeBytes ?? (async () => {
    const info = await statfs(dir);
    return info.bavail * info.bsize;
  });
  // flock(1) locks the inherited open file description. The parent retains that
  // descriptor until its serialized work drains, including rename and fsync.
  // The lock is on the v1 directory, so a reader of either format excludes the other.
  let directoryFd;
  function claimDirectory() {
    if (directoryFd !== undefined) return;
    const fd = openSync(dir, 'r');
    const result = spawnSync('flock', ['--exclusive', '--nonblock', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    if (result.status !== 0) {
      closeSync(fd);
      throw new Error('Inventory volume lock unavailable.');
    }
    directoryFd = fd;
  }
  // id -> { root, status, bytes, legacy? }. status: ok | migration_pending | migration_blocked | integrity_failed.
  const records = new Map();
  // Operations whose root or record cannot be read. Their IDs stay reserved and their files untouched.
  const unreadable = new Map();
  // Bytes on the volume that belong to no live operation: preserved v1 records, unreadable files, orphans.
  let extraBytes = 0;
  const views = new Map();
  let serial = Promise.resolve();
  let loaded = false;
  let closed = false;
  let timer;
  let timerDue;
  let execution;
  let muteUntil = 0;
  let mutationTimes = [];

  const channelFor = origin => (origin === 'backup' ? config.backupForum : config.forum)?.channelId;
  const allowed = entry => entry && channelFor(entry.root.origin) === entry.root.scopeId;
  const storeBytes = () => extraBytes + [...records.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  const generationBytes = root => heldGenerations(root).reduce((sum, gen) => sum + gen.bytes, 0);

  function serially(task) {
    const result = serial.then(task);
    serial = result.catch(() => {});
    return result;
  }

  function stopWriter(id) {
    // A failed sync can follow a successful rename. Only a fresh load can establish which root is present.
    // Keep the lock until exit.
    closed = true;
    clearTimeout(timer);
    execution?.controller.abort(new Error('Inventory checkpoint uncertain.'));
    console.warn('[rhea-telegram] inventory checkpoint uncertain; restart required', { id });
  }

  // The verified view of one generation, cached for the few generations in use.
  async function viewFor(root, gen) {
    const key = root.id + ':' + gen.generation;
    let view = views.get(key);
    if (!view || view.pages !== gen.pages) {
      view = { ...await openGeneration(filesOf(root.id), physicalScope(root), gen), pages: gen.pages };
      views.delete(key);
      views.set(key, view);
      while (views.size > 6) views.delete(views.keys().next().value);
    }
    return view;
  }

  // Replaces the root: the commit point of every change. Generations the new root no longer references are
  // removed afterwards; a crash between the two leaves them as orphans that the next load collects.
  async function commit(entry, patch, retire = [], exact = false) {
    const next = exact ? { ...entry.root, ...patch } : { ...entry.root, ...patch, version: entry.root.version + 1, updatedAt: now() };
    if (Buffer.byteLength(JSON.stringify(next)) > maxRootBytes) return false;
    if (closed || directoryFd === undefined) throw new Error('Inventory writer stopped.');
    await failpoint('before_root');
    let written;
    try {
      written = await filesOf(next.id).writeRoot(next);
    } catch (cause) {
      stopWriter(next.id);
      throw cause;
    }
    entry.root = next;
    entry.rootBytes = written.bytes;
    entry.bytes = written.bytes + generationBytes(next);
    await failpoint('after_root');
    const keep = new Set(heldGenerations(next).map(gen => gen.generation));
    for (const gen of retire.filter(gen => gen && !keep.has(gen.generation))) {
      views.delete(next.id + ':' + gen.generation);
      await failpoint('before_retire');
      await rm(generationDir(filesOf(next.id).root, gen.generation), { recursive: true, force: true }).catch(() => {
        extraBytes += gen.bytes;
        console.warn('[rhea-telegram] inventory generation kept as orphan', { id: next.id });
      });
    }
    return true;
  }

  // The next generation number: past the root's counter and past any directory already on disk (an orphan
  // build keeps its number, so a new generation never mixes with its files).
  async function nextGenerationFor(id, root) {
    let highest = 0;
    for (const name of await readdir(filesOf(id).root).catch(() => [])) {
      const match = /^g(\d+)$/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return Math.max(root?.nextGeneration ?? 1, highest + 1);
  }

  // Room for `bytes` more in one operation, in the store and on the volume (keeping the reserve).
  async function fits(entry, bytes) {
    if ((entry ? entry.bytes : 0) + bytes > limits.operationBytes) return false;
    if (storeBytes() + bytes > limits.storeBytes) return false;
    return (await available()) - bytes >= limits.reserveBytes;
  }

  // Writes pages as a new generation (migration, consolidation). Nothing is visible until a root references it.
  // Builds a new generation page by page (migration, consolidation). Nothing is visible until a root
  // references the returned generation; pages are streamed, never all held in memory.
  function generationBuilder(root, start) {
    const files = filesOf(root.id);
    const scope = physicalScope(root);
    const seen = new Set();
    let block = [];
    let gen = start;
    return {
      get gen() { return gen; },
      async add(page, cursor = null) {
        const ordinal = gen.pages + 1;
        const ids = [...new Set(rowsOf(page).map(row => row.id))].filter(id => !seen.has(id));
        ids.forEach(id => seen.add(id));
        const node = { generation: gen.generation, ordinal, runId: gen.runId, prev: gen.head, next: cursor, ids, rows: rowsOf(page).length };
        const boundary = ordinal % checkpointEvery === 0;
        const written = await files.writePage(scope, gen.generation, ordinal, page, node, boundary && (digest => ({
          generation: gen.generation, through: ordinal, manifests: [...block.map(item => item.digest), digest],
          ids: [...block.flatMap(item => item.ids), ...ids], cursors: [...block.map(item => item.next), node.next].filter(Boolean) })));
        block = boundary ? [] : [...block, { digest: written.manifest.digest, ids, next: node.next }];
        gen = { ...gen, pages: ordinal, rows: gen.rows + ids.length, empty: gen.empty + (rowsOf(page).length ? 0 : 1),
          bytes: gen.bytes + written.bytes, head: written.manifest.digest,
          checkpoints: boundary ? [...gen.checkpoints, written.checkpoint.digest] : gen.checkpoints };
        await failpoint('generation_page');
      },
    };
  }

  async function writeGeneration(root, gen, pages, cursors = []) {
    const builder = generationBuilder(root, gen);
    for (const [index, page] of pages.entries()) await builder.add(page, cursors[index] ?? null);
    return builder.gen;
  }

  // The page at a display index: the baseline's pages as they are, then the candidate's without records the
  // baseline already shows (the v1 projection, from segments).
  async function pageAt(root, index) {
    const { baseline, candidate } = root;
    const files = filesOf(root.id);
    const scope = physicalScope(root);
    const inBaseline = baseline && index < baseline.pages;
    const gen = inBaseline ? baseline : candidate;
    const ordinal = index - (inBaseline ? 0 : baseline?.pages ?? 0) + 1;
    if (!gen || ordinal < 1 || ordinal > gen.pages) return null;
    const view = await viewFor(root, gen);
    const manifest = await files.readManifest(scope, gen.generation, ordinal, view.digests.get(ordinal));
    const { value: page } = await files.readSegment(scope, gen.generation, ordinal, manifest.value.segment.digest);
    if (inBaseline || !baseline) return page;
    const earlier = (await viewFor(root, baseline)).ids;
    const key = page.forum.posts ? 'posts' : 'topics';
    return { ...page, forum: { ...page.forum, [key]: rowsOf(page).filter(row => !earlier.has(row.id)) } };
  }

  function integrityFailed(entry, failure) {
    if (entry.status === 'ok') entry.status = 'integrity_failed';
    views.forEach((_, key) => key.startsWith(entry.root.id + ':') && views.delete(key));
    console.warn('[rhea-telegram] inventory integrity check failed', { id: entry.root.id, reason: reasonOf(failure) });
  }

  // ----- Migration from v1 -----

  // Builds the v2 form of a v1 record beside it, proves that every page and the summary read back the same,
  // then commits a root. The v1 file is never modified. Returns the new entry, or a status when it cannot.
  async function migrate(id, record, sealed, previous) {
    const split = generationsOfV1(record);
    let nextGeneration = await nextGenerationFor(id, previous?.root);
    const root = { schema: 2, id, runId: record.runId, origin: record.origin, scopeId: record.scopeId, topicId: record.topicId,
      channelId: record.channelId, state: record.state, coverage: record.coverage, version: record.version,
      createdAt: record.createdAt, updatedAt: record.updatedAt, waitUntil: record.waitUntil, reason: record.reason,
      attempts: record.attempts ?? 0, dismissed: record.dismissed, cursor: record.cursor ?? null, prior: record.prior,
      pinned: Boolean(record.confirmedIds), baseline: null, candidate: null, union: 0 };
    const bytes = sealed.length * 1.6 + 64 * 1024;
    if (!await fits(null, bytes)) return { status: 'migration_pending', reason: 'space' };
    const files = filesOf(id);
    const built = [];
    try {
      await ensureDirectory(base);
      if (split.baseline?.length) {
        root.baseline = await writeGeneration(root, emptyGeneration(nextGeneration++, record.runId), split.baseline);
        // A completed v1 traversal stays evidence of that run.
        if (split.baselineComplete) root.baseline.complete = { runId: record.runId, at: record.updatedAt };
        built.push(root.baseline);
      }
      if (split.candidate) {
        // The cursors the traversal returned, in order: the loop check of a resumed traversal needs them.
        const seen = record.seen ?? [];
        root.candidate = await writeGeneration(root, emptyGeneration(nextGeneration++, record.runId), split.candidate,
          split.candidate.map((_, index) => seen[index] ?? null));
        built.push(root.candidate);
      }
      root.nextGeneration = nextGeneration;
      await failpoint('migration_built');
      // Verification reads everything back from disk.
      for (const gen of built) views.delete(id + ':' + gen.generation);
      const baselineIds = root.baseline ? (await viewFor(root, root.baseline)).ids : new Set();
      const candidateView = root.candidate && await viewFor(root, root.candidate);
      root.union = new Set([...baselineIds, ...(candidateView?.ids ?? [])]).size;
      const entry = { root, status: 'ok', bytes: 0 };
      const expected = summaryV1(record);
      const actual = summary(entry);
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const { view: _view, storage: _storage, ...comparable } = actual;
      let equivalent = same(JSON.parse(JSON.stringify(expected)), JSON.parse(JSON.stringify(comparable)));
      for (let index = 0; equivalent && index < record.pages.length; index++) {
        equivalent = same(projectedV1(record, index), await pageAt(root, index));
      }
      // A resumed traversal must skip the same records and recognise the same cursors as in v1.
      if (equivalent && root.candidate) {
        const visited = new Set(record.reconciling ? record.visited : record.ids);
        equivalent = visited.size === candidateView.ids.size && [...visited].every(item => candidateView.ids.has(item)) &&
          (record.seen ?? []).every(cursor => candidateView.cursors.has(cursor)) &&
          candidateView.cursors.size === new Set(record.seen ?? []).size;
      }
      if (equivalent && !root.pinned && root.baseline && root.union !== record.ids.length) equivalent = false;
      if (!equivalent) {
        console.warn('[rhea-telegram] inventory migration refused: projection differs', { id });
        await discard(files.root, built, previous);
        return { status: 'migration_blocked', reason: 'verification' };
      }
      await failpoint('migration_verified');
      // The root keeps the v1 version and times: the summary after migration is the summary before it.
      entry.root = { ...root, migratedFrom: { format: 1, digest: digestOf(sealed), at: root.version } };
      if (!await commit(entry, {}, previous ? live(previous.root) : [], true)) return { status: 'migration_blocked', reason: 'root' };
      return { entry };
    } catch (failure) {
      if (closed) throw failure;
      await discard(files.root, built, previous).catch(() => {});
      console.warn('[rhea-telegram] inventory migration not completed', { id, reason: failure.code ?? reasonOf(failure) });
      return { status: failure.code === 'ENOSPC' ? 'migration_pending' : 'migration_blocked', reason: failure.code ?? 'io' };
    }
  }

  // Removes a build that was never committed (and its operation folder when nothing else was there).
  async function discard(folder, built, previous) {
    for (const gen of built) await rm(generationDir(folder, gen.generation), { recursive: true, force: true });
    if (!previous) await rm(folder, { recursive: true, force: true });
  }

  // A v1 record served read-only while it cannot be migrated: the same summary and pages, no actions.
  function legacyEntry(record, status) {
    const root = { ...record, schema: 1 };
    return { root, legacy: record, status, bytes: 0 };
  }

  // The summary of a v1 record served read-only. A run the v1 reader left `running` is not running any more:
  // it is shown as the v1 reader would show it after a restart, without writing anything.
  function legacySummary(entry) {
    const record = elapsedStates.has(entry.legacy.state) ?
      { ...entry.legacy, state: entry.legacy.state === 'cancelling' ? 'cancelled' : 'interrupted', reason: 'reader_restarted' } :
      entry.legacy;
    return { ...summaryV1(record), actions: [], view: 'v1', storage: { status: entry.status, format: 1 } };
  }

  // Read-only inspection before an authorized migration: what is on the volume, what migrating it needs, and
  // what would stop it. Reads and decrypts v1 records in memory; writes nothing; returns counts and IDs only.
  async function preflight() {
    const totals = { v1Records: 0, v1Bytes: 0, readable: 0, unreadable: 0, migrated: 0, diverged: 0, pending: 0,
      active: 0, willBeInterrupted: 0, recoverable: 0, completed: 0, estimatedBytes: 0 };
    const operations = [];
    for (const filename of (await readdir(dir).catch(() => [])).filter(name => /^[a-f0-9-]{36}\.enc$/.test(name))) {
      const id = filename.slice(0, -4);
      if (!operationId(id)) continue;
      const sealed = await readFile(join(dir, filename));
      totals.v1Records++;
      totals.v1Bytes += sealed.length;
      const current = records.get(id);
      const row = { id, bytes: sealed.length };
      operations.push(row);
      if (current && !current.legacy && current.root.migratedFrom?.digest === digestOf(sealed)) {
        totals.migrated++;
        row.status = 'migrated';
        continue;
      }
      let record;
      try {
        record = JSON.parse(await legacyStore(config, dir, id).read());
        if (record?.id !== id || record.schema !== 1) throw new IntegrityError('schema');
      } catch (failure) {
        totals.unreadable++;
        row.status = 'unreadable';
        row.reason = reasonOf(failure);
        continue;
      }
      totals.readable++;
      if (current && !current.legacy) {
        totals.diverged++;
        row.status = 'diverged';
        continue;
      }
      totals.pending++;
      row.status = 'pending';
      row.state = record.state;
      row.pages = record.pages.length;
      row.authorized = policy.allows(id);
      if (elapsedStates.has(record.state)) totals.willBeInterrupted++;
      else if (activeStates.has(record.state)) totals.active++;
      if (['interrupted', 'paused', 'partial', 'failed', 'cancelled'].includes(record.state)) totals.recoverable++;
      if (record.state === 'completed') totals.completed++;
      // Measured: v2 holds a v1 record in about its own size plus a manifest node per page.
      row.estimatedBytes = Math.ceil(sealed.length * 1.1) + record.pages.length * 1024 + 4096;
      totals.estimatedBytes += row.estimatedBytes;
    }
    const free = await available().catch(() => null);
    totals.freeBytes = free;
    totals.storeBytes = storeBytes();
    totals.fits = free !== null && free - totals.estimatedBytes >= limits.reserveBytes &&
      totals.storeBytes + totals.estimatedBytes <= limits.storeBytes;
    return { migration: policy.mode, limits: { ...limits }, totals, operations,
      // The v1 files stay; the released v1 reader keeps reading them after a rollback of the application.
      rollback: { v1FilesKept: true, exportNeededForV2Progress: true } };
  }

  async function load() {
    if (closed) throw new Error('Inventory writer stopped.');
    if (loaded) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    claimDirectory();
    extraBytes = 0;
    // v2 roots first: they decide which v1 records are already migrated. The v2 folder is created by the first
    // v2 write, so a reader that migrates nothing and starts nothing changes nothing on the volume.
    await removeTemporaries(base);
    const roots = new Map();
    for (const item of await readdir(base, { withFileTypes: true }).catch(failure => {
      if (failure.code === 'ENOENT') return [];
      throw failure;
    })) {
      if (!item.isDirectory() || !operationId(item.name)) continue;
      try {
        const root = await filesOf(item.name).readRoot();
        if (root?.id !== item.name || root.schema !== 2) throw new IntegrityError('schema');
        roots.set(item.name, root);
      } catch (failure) {
        if (failure.rheaReason === 'missing') continue; // A build that never committed a root: an orphan.
        unreadable.set(item.name, reasonOf(failure));
        console.warn('[rhea-telegram] inventory record unreadable', { id: item.name, reason: reasonOf(failure) });
      }
    }
    // Files no root references (generations retired just before a crash, builds that never committed, pages
    // written after the last committed root) stay where they are for inspection: they are counted as orphans,
    // never shown, and removed only by approved maintenance. New generations never reuse their numbers.
    const usage = await accountBytes(base, roots);
    for (const [id, root] of roots) {
      const counted = usage.get(id);
      records.set(id, { root, status: 'ok', bytes: counted?.reachable ?? 0 });
      extraBytes += (counted?.orphan ?? 0) + (counted?.temporary ?? 0);
    }
    // v1 records: migrate, keep, or serve read-only.
    for (const filename of await readdir(dir)) {
      // A v1 write interrupted before its rename leaves a private temporary file; the record kept its state.
      if (/^\.(?:[a-f0-9-]{36}|writer)\.enc\.[a-f0-9]{16}$/.test(filename)) {
        await rm(join(dir, filename), { force: true });
        continue;
      }
      if (/^\.[a-f0-9-]{36}\.pre-export\.[a-f0-9]{16}$/.test(filename)) {
        extraBytes += (await stat(join(dir, filename))).size;
        continue;
      }
      const id = filename.endsWith('.enc') && filename.slice(0, -4);
      if (!operationId(id)) continue;
      const sealed = await readFile(join(dir, filename));
      extraBytes += sealed.length;
      const current = records.get(id);
      if (unreadable.has(id)) continue;
      if (current && current.root.migratedFrom?.digest === digestOf(sealed)) continue; // Preserved original.
      let record;
      try {
        record = JSON.parse(await legacyStore(config, dir, id).read());
        if (record?.id !== id || record.schema !== 1) throw Object.assign(new Error('schema'), { rheaReason: 'schema' });
      } catch (failure) {
        if (current) {
          // A v1 file that changed after migration and cannot be read: keep both, accept no writes.
          current.status = 'migration_blocked';
          continue;
        }
        unreadable.set(id, reasonOf(failure));
        // The operation UUID and a reason only: no content, owner or key material.
        console.warn('[rhea-telegram] inventory record unreadable', { id, reason: reasonOf(failure) });
        continue;
      }
      if (current) {
        // The v1 record changed after it was migrated: a rollback ran the v1 reader. If v2 has made no progress
        // since, the v1 record is the latest and is migrated again; otherwise both progressed and neither is
        // discarded or written.
        if (current.root.version > (current.root.migratedFrom?.at ?? 0) && current.root.owner !== 'v1') {
          current.status = 'migration_blocked';
          console.warn('[rhea-telegram] inventory formats diverged; read-only until reviewed', { id });
          continue;
        }
      }
      if (!policy.allows(id)) {
        // Not authorized: the v1 record is served read-only exactly as v1 shows it, and nothing is written.
        records.set(id, legacyEntry(record, 'migration_not_authorized'));
        continue;
      }
      const result = await migrate(id, record, sealed, current);
      if (result.entry) records.set(id, result.entry);
      else records.set(id, legacyEntry(record, result.status));
    }
    const unreadableUsage = await accountBytes(base, new Map());
    for (const id of unreadable.keys()) {
      const usage = unreadableUsage.get(id);
      if (usage) extraBytes += usage.orphan + usage.temporary;
    }
    loaded = true;
    const waiting = [...records.values()].filter(entry => entry.legacy);
    if (waiting.length) {
      // Counts only: no titles, cursors, owners or keys.
      const report = await preflight();
      console.warn('[rhea-telegram] inventory v1 records not migrated', { migration: policy.mode, ...report.totals });
    }
    // An export for a rollback that did not happen (the v1 file is unchanged): v2 resumes ownership.
    for (const entry of records.values()) {
      if (entry.status !== 'ok' || entry.root.owner !== 'v1') continue;
      await commit(entry, { owner: undefined, migratedFrom: { ...entry.root.migratedFrom, at: entry.root.version + 1 } });
    }
    // Incremental reads that stopped mid-page resume from their last committed page: what is committed is a
    // prefix of the delta, and the cursor in the same root says where it continues.
    for (const entry of records.values()) {
      if (entry.status !== 'ok' || entry.root.sync?.state !== 'running') continue;
      if (!await commit(entry, { sync: { ...entry.root.sync, state: 'queued', reason: 'reader_restarted' } })) throw new Error('Inventory storage limit.');
    }
    // Readers that stopped mid-page: their runs are interrupted, as in v1.
    for (const entry of records.values()) {
      if (entry.status !== 'ok' || !elapsedStates.has(entry.root.state)) continue;
      const state = entry.root.state === 'cancelling' ? 'cancelled' : 'interrupted';
      if (!await commit(entry, { state, reason: 'reader_restarted' })) throw new Error('Inventory storage limit.');
    }
  }

  function schedule() {
    if (closed || !loaded || execution) return;
    const rows = [...records.values()].filter(entry => entry.status === 'ok');
    const pending = rows.filter(entry =>
      allowed(entry) && ['queued', 'waiting_telegram', 'waiting_connector'].includes(entry.root.state));
    const syncing = rows.filter(entry => allowed(entry) && syncWaiting.has(entry.root.sync?.state));
    const orphaned = rows.some(entry => elapsedStates.has(entry.root.state) || entry.root.sync?.state === 'running');
    const dueAt = rows.map(entry => autonomousDue(entry)).filter(at => at !== null);
    if (!pending.length && !syncing.length && !orphaned && !dueAt.length) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const next = orphaned ? now() : Math.min(...pending.map(entry => entry.root.waitUntil ?? now()),
      ...syncing.map(entry => entry.root.sync.waitUntil ?? now()), ...dueAt);
    const delay = Math.max(minDelay, muteUntil - now(), next - now());
    const due = now() + delay;
    if (timer && timerDue <= due) return;
    clearTimeout(timer);
    timerDue = due;
    timer = setTimeout(() => {
      timer = undefined;
      void advance().catch(() => {
        // A failed checkpoint leaves the last committed root on disk.
        console.warn('[rhea-telegram] inventory checkpoint unavailable');
        muteUntil = now() + 5000;
        schedule();
      });
    }, delay);
    timer.unref?.();
  }

  // The page transaction: segment and manifest node (and a checkpoint every 64 pages) are written, synced and
  // made durable in their directory; then the root that references them replaces the previous one. Until that
  // rename, the operation is exactly as before.
  async function appendPage(entry, page, forum, target = entry.root.candidate) {
    const root = entry.root;
    const gen = target;
    const ordinal = gen.pages + 1;
    const view = await viewFor(root, gen);
    const earlier = target === root.candidate && root.baseline ? (await viewFor(root, root.baseline)).ids : null;
    const ids = [...new Set(rowsOf(page).map(row => row.id))];
    const node = { generation: gen.generation, ordinal, runId: gen.runId, prev: gen.head, next: forum.next ?? null,
      ids, rows: rowsOf(page).length };
    const estimate = Buffer.byteLength(JSON.stringify(page)) + Buffer.byteLength(JSON.stringify(node)) + 512 +
      (ordinal % checkpointEvery === 0 ? 64 * 1024 : 0);
    if (estimate > maxSegmentBytes || !await fits(entry, estimate)) return null;
    const boundary = ordinal % checkpointEvery === 0;
    const block = view.tail;
    let written;
    try {
      written = await filesOf(root.id).writePage(physicalScope(root), gen.generation, ordinal, page, node, boundary && (digest => ({
      generation: gen.generation, through: ordinal, manifests: [...block.map(item => item.digest), digest],
      ids: [...block.flatMap(item => item.ids), ...ids], cursors: [...block.map(item => item.next), node.next].filter(Boolean) })));
    } catch (failure) {
      // A failure at or after a rename (or a directory sync) leaves the disk in a state this process cannot
      // establish: stop writing until a restart reloads the committed root, as for an uncertain root write.
      if (failure.uncertain) {
        stopWriter(root.id);
        throw failure;
      }
      // Before any rename nothing changed: the root still names the previous page. The run stops as Partial.
      console.warn('[rhea-telegram] inventory page not written', { id: root.id, reason: failure.code ?? reasonOf(failure) });
      return null;
    }
    await failpoint('page_written');
    const next = { ...gen, pages: ordinal, rows: gen.rows + ids.length, empty: gen.empty + (ids.length ? 0 : 1),
      bytes: gen.bytes + written.bytes, head: written.manifest.digest,
      checkpoints: boundary ? [...gen.checkpoints, written.checkpoint.digest] : gen.checkpoints };
    const added = earlier ? ids.filter(id => !earlier.has(id)).length : ids.length;
    return { gen: next, added, commitView() {
      view.digests.set(ordinal, written.manifest.digest);
      ids.forEach(id => view.ids.add(id));
      if (node.next) view.cursors.add(node.next);
      view.tail = boundary ? [] : [...view.tail, { ...node, digest: written.manifest.digest }];
      view.pages = ordinal;
    } };
  }

  async function apply(entry, result) {
    const record = entry.root;
    if (transient.has(result.state)) {
      const attempts = record.attempts + 1;
      if (result.state === 'rate_limited' && result.retryAt > now()) {
        return commit(entry, { state: 'waiting_telegram', waitUntil: result.retryAt, reason: 'rate_limited' });
      }
      if (attempts <= 8) return commit(entry, { attempts, state: 'waiting_connector',
        waitUntil: now() + Math.min(30_000, 1000 * 2 ** (attempts - 1)),
        reason: result.state === 'busy' ? 'busy' : 'connector_unavailable' });
    }
    const reconciling = Boolean(record.baseline && record.candidate);
    if (reconciliation.has(result.state) && record.cursor && !reconciling) {
      // Keep confirmed pages available while rebuilding the cursor. Only a completed traversal supersedes them:
      // the traversal so far becomes the baseline and a new candidate generation starts.
      const generation = await nextGenerationFor(record.id, record);
      return commit(entry, { state: 'queued', cursor: null, baseline: record.candidate, pinned: false,
        union: record.candidate.rows, candidate: emptyGeneration(generation, record.runId), nextGeneration: generation + 1,
        ...deltaReset(record).patch }, deltaReset(record).retire);
    }
    const expected = record.topicId === undefined ? 'forum_topics' : 'forum_page';
    const forum = result.state === expected && forumResponse(expected, result.forum);
    const view = forum && record.candidate && await viewFor(record, record.candidate);
    if (forum && forum.channelId === record.scopeId &&
        (record.topicId === undefined ? forum.scope === (record.origin === 'backup' ? 'backup' : undefined) :
          forum.topicId === record.topicId) && (!forum.next || (!view.cursors.has(forum.next) && forum.next !== record.cursor))) {
      const rows = forum.topics ?? forum.posts;
      const known = view.ids;
      const newRows = rows.filter(row => !known.has(row.id));
      const page = { state: expected, forum: { ...forum, next: null,
        [forum.topics ? 'topics' : 'posts']: newRows } };
      if (displayPages(record) + 1 >= limits.pages && forum.next) return commit(entry, { state: 'partial', reason: 'page_limit' });
      const appended = await appendPage(entry, page, forum);
      if (appended) {
        const candidate = appended.gen;
        const done = !forum.next;
        // A finished traversal supersedes the pages read before it: each record once, with its current data.
        // An unfinished one keeps them as the best evidence.
        // A completed traversal replaces the base every delta extended: they are retired, and the frontier
        // becomes the newest post this traversal confirmed.
        const patch = done ?
          { baseline: { ...candidate, complete: { runId: record.runId, at: now() } }, candidate: null, pinned: true,
            union: candidate.rows, ...deltaReset(record).patch,
            ...(record.topicId !== undefined && { frontier: { through: newestOf(view.ids, rows), at: now(), delta: null } }) } :
          { candidate, union: record.union + appended.added };
        const coverage = forum.next ? 'partial' : candidate.rows ? 'verified' : 'empty';
        if (await commit(entry, { channelId: forum.channelId, cursor: forum.next, attempts: 0, ...patch,
          state: forum.next ? 'queued' : 'completed', coverage, prior: forum.next ? record.prior : undefined, reason: undefined,
        }, done ? [record.baseline, ...deltaReset(record).retire] : [])) {
          appended.commitView();
          return true;
        }
      }
      return commit(entry, { state: 'partial', coverage: displayPages(record) ? 'partial' : 'unavailable', reason: 'storage_limit' });
    }
    const hasPages = displayPages(record) > 0;
    const reason = blocked.has(result.state) || reconciliation.has(result.state) || result.state === 'forum_unavailable' ?
      result.state : forum ? 'forum_changed' : 'connector_unavailable';
    return commit(entry, { state: (hasPages || transient.has(result.state)) ? 'partial' : 'failed',
      coverage: blocked.has(result.state) ? 'blocked' : hasPages ? 'partial' : 'unavailable', reason });
  }

  // A retry reads the scope again but keeps the current result, each record once, until its traversal
  // completes. The pages shown so far become the baseline: as they are when nothing needs to change, else
  // consolidated into one new generation.
  async function retry(entry, state = 'queued') {
    const root = entry.root;
    const total = displayPages(root);
    const prior = root.state === 'completed' ? { runId: root.runId, count: summary(entry).processed, pages: total } : root.prior;
    const runId = randomUUID();
    const reset = { runId, state, dismissed: false, attempts: 0, cursor: null, reason: undefined };
    let nextGeneration = await nextGenerationFor(root.id, root);
    // A candidate that never committed a page adds nothing to what is shown.
    const parts = live(root).filter(gen => gen.pages);
    let baseline = null;
    let baselinePages = prior && Math.min(prior.pages, total);
    if (parts.length === 1 && !parts[0].empty) {
      // The pages shown are exactly one generation's pages: it becomes the baseline as it is, without a copy.
      baseline = parts[0];
    } else if (parts.length) {
      // Consolidate: the pages shown, without empty ones, into one new generation, streamed page by page. The
      // estimate is the bytes of the generations it reads, an upper bound of what it writes.
      if (!await fits(entry, parts.reduce((sum, gen) => sum + gen.bytes, 0))) return false;
      const builder = generationBuilder(root, emptyGeneration(nextGeneration++, runId));
      baselinePages = prior && 0;
      for (let index = 0; index < total; index++) {
        const page = await pageAt(root, index);
        if (!rowsOf(page).length) continue;
        if (prior && index < prior.pages) baselinePages++;
        await builder.add(page);
      }
      // A consolidated baseline mixes a confirmed result with unfinished evidence: it is not a completed traversal.
      if (builder.gen.pages) baseline = builder.gen;
      await failpoint('consolidated');
    }
    // A full traversal takes precedence over incremental reads: a delta being read is abandoned. Completed
    // deltas stay only while the baseline they extend is still the one shown.
    const keepDeltas = baseline === root.baseline && Boolean(root.baseline?.complete);
    const incremental = keepDeltas ? { sync: undefined } : deltaReset(root).patch;
    const patch = { ...reset, ...incremental, prior: prior && { ...prior, pages: baselinePages },
      ...(baseline ?
        { baseline, pinned: true, union: baseline.rows, coverage: 'partial',
          candidate: emptyGeneration(nextGeneration, runId), nextGeneration: nextGeneration + 1 } :
        { baseline: null, candidate: emptyGeneration(nextGeneration, runId), nextGeneration: nextGeneration + 1,
          pinned: false, union: 0, channelId: undefined, coverage: 'not_queried' }) };
    return commit(entry, patch, [...live(root), ...(keepDeltas ? [root.sync?.gen] : deltaReset(root).retire)]);
  }

  async function advance() {
    const job = await serially(async () => {
      if (execution || closed) return;
      for (const entry of records.values()) {
        if (entry.status !== 'ok') continue;
        if (entry.root.sync?.state === 'running') {
          if (!await commit(entry, { sync: { ...entry.root.sync, state: 'queued' } })) throw new Error('Inventory storage limit.');
        }
        if (!elapsedStates.has(entry.root.state)) continue;
        const state = entry.root.state === 'cancelling' ? 'cancelled' : 'interrupted';
        if (!await commit(entry, { state, reason: 'connector_unavailable' })) throw new Error('Inventory storage limit.');
      }
      await autonomous();
      // Give other scopes a turn between pages. Full traversals and incremental reads share one queue and one
      // reader: one page at a time, oldest first, so neither can monopolise the connector.
      const full = [...records.values()].filter(row => row.status === 'ok' && allowed(row) &&
        ['queued', 'waiting_connector', 'waiting_telegram'].includes(row.root.state) && !(row.root.waitUntil > now()))
        .map(entry => ({ entry, at: entry.root.updatedAt }));
      const incremental = [...records.values()].filter(row => row.status === 'ok' && allowed(row) && row.root.state === 'completed' &&
        syncWaiting.has(row.root.sync?.state) && !(row.root.sync.waitUntil > now()))
        .map(entry => ({ entry, at: entry.root.sync.updatedAt, sync: true }));
      const pick = [...full, ...incremental].sort((a, b) => a.at - b.at)[0];
      if (!pick) return;
      const entry = pick.entry;
      if (pick.sync) {
        try {
          await viewFor(entry.root, entry.root.baseline);
          await viewFor(entry.root, entry.root.sync.gen);
        } catch (failure) {
          if (!(failure instanceof IntegrityError)) throw failure;
          integrityFailed(entry, failure);
          return;
        }
        if (!await commit(entry, { sync: { ...entry.root.sync, state: 'running', waitUntil: undefined, updatedAt: now() } })) {
          throw new Error('Inventory storage limit.');
        }
        execution = { id: entry.root.id, controller: new AbortController(), sync: entry.root.sync.id };
        return { entry, ...execution };
      }
      if (!entry.root.candidate) {
        // A run with no traversal yet (a v1 record migrated before its first page).
        const generation = await nextGenerationFor(entry.root.id, entry.root);
        if (!await commit(entry, { candidate: emptyGeneration(generation, entry.root.runId),
          nextGeneration: generation + 1 })) throw new Error('Inventory storage limit.');
      }
      try {
        await viewFor(entry.root, entry.root.candidate);
        if (entry.root.baseline) await viewFor(entry.root, entry.root.baseline);
      } catch (failure) {
        if (!(failure instanceof IntegrityError)) throw failure;
        integrityFailed(entry, failure);
        return;
      }
      if (!await commit(entry, { state: 'running', waitUntil: undefined })) throw new Error('Inventory storage limit.');
      execution = { id: entry.root.id, controller: new AbortController() };
      return { entry, ...execution };
    });
    if (!job) return schedule();
    const { entry, controller } = job;
    const { topicId, origin } = entry.root;
    const cursor = job.sync ? entry.root.sync.cursor : entry.root.cursor;
    try {
      const result = await readPage(topicId === undefined ? 'forumtopics' : 'forumpage',
        { cursor, ...(topicId !== undefined && { topicId }), ...(origin === 'backup' && { scope: 'backup' }) },
        controller.signal).catch(() => ({ state: 'unavailable' }));
      await failpoint(job.sync ? 'sync_read_returned' : 'read_returned');
      await serially(async () => {
        try {
          if (closed) return;
          const saved = job.sync ? (entry.root.sync?.id === job.sync && entry.root.sync.state === 'running' ?
            await applySync(entry, result) : true) :
            entry.root.state === 'cancelling' ? await commit(entry, { state: 'cancelled' }) :
              entry.root.state === 'running' ? await apply(entry, result) : true;
          if (!saved) throw new Error('Inventory storage limit.');
        } catch (failure) {
          if (!(failure instanceof IntegrityError) || closed) throw failure;
          integrityFailed(entry, failure);
        } finally {
          execution = undefined;
        }
      });
    } finally {
      schedule();
    }
  }

  async function get(query) {
    if (query.id) {
      const entry = records.get(query.id);
      if (!allowed(entry)) return error('not_found', 404);
      const operation = () => entry.legacy ? legacySummary(entry) : summary(entry);
      if (query.page === undefined) return operationReply({ operation: operation() });
      if (query.runId !== entry.root.runId) return error('conflict', 409);
      const index = Number(query.page);
      if (query.view !== undefined && query.view !== operation().view) return error('conflict', 409);
      if (entry.legacy) {
        if (!entry.legacy.pages[index]) return error('not_found', 404);
        return operationReply({ operation: operation(), page: projectedV1(entry.legacy, index) });
      }
      if (index >= displayPages(entry.root)) return error('not_found', 404);
      try {
        return operationReply({ operation: operation(), page: await pageAt(entry.root, index) });
      } catch (failure) {
        if (!(failure instanceof IntegrityError)) throw failure;
        integrityFailed(entry, failure);
        return error('unavailable', 503);
      }
    }
    const rows = [...records.values()].filter(allowed);
    const visible = rows.filter(entry => !entry.root.dismissed && (!query.state || entry.root.state === query.state))
      .sort((a, b) => b.root.updatedAt - a.root.updatedAt || a.root.id.localeCompare(b.root.id));
    const offset = Number(query.offset ?? 0);
    const active = rows.filter(entry => activeStates.has(entry.root.state)).length;
    return operationReply({ active, operations: visible.slice(offset, offset + 20).map(entry => entry.legacy ?
      legacySummary(entry) : summary(entry)),
    next: offset + 20 < visible.length ? offset + 20 : null });
  }

  async function change(command) {
    let entry;
    if (command.action === 'start') {
      if (unreadable.has(command.key)) return error('conflict', 409);
      entry = records.get(command.key);
      const scope = scopeFor(command);
      if (entry && (!allowed(entry) || scopeFor(entry.root) !== scope)) return error('conflict', 409);
      entry ??= [...records.values()].find(row => allowed(row) && scopeFor(row.root) === scope);
      if (entry) {
        if (entry.root.dismissed && entry.status === 'ok' && !await commit(entry, { dismissed: false })) return error('capacity', 409);
        return operationReply({ operation: entry.legacy ? legacySummary(entry) : summary(entry) });
      }
      if (records.size + unreadable.size >= limits.records) return error('capacity', 409);
      const scopeId = channelFor(command.origin);
      if (!scopeId) return error('not_allowed', 403);
      if (!await fits(null, 4096)) return error('capacity', 409);
      const runId = randomUUID();
      entry = { root: { schema: 2, id: command.key, runId, origin: command.origin, scopeId, topicId: command.topicId,
        state: 'queued', coverage: 'not_queried', version: 0, createdAt: now(), cursor: null, attempts: 0,
        baseline: null, candidate: emptyGeneration(1, runId), nextGeneration: 2, pinned: false, union: 0 },
      status: 'ok', bytes: 0 };
      await ensureDirectory(base);
      if (!await commit(entry, {})) return error('capacity', 409);
      records.set(entry.root.id, entry);
    } else {
      entry = records.get(command.id);
      if (!allowed(entry)) return error('not_found', 404);
      if (entry.status !== 'ok' || command.runId !== entry.root.runId ||
          !actionsFor(entry.root.state, entry.root.reason).includes(command.action)) {
        return error('conflict', 409);
      }
      const running = execution?.id === entry.root.id;
      let saved;
      try {
        if (command.action === 'retry') {
          // A retry cannot bring forward a Telegram FloodWait either.
          saved = await retry(entry, entry.root.waitUntil > now() ?
            (entry.root.reason === 'rate_limited' ? 'waiting_telegram' : 'waiting_connector') : 'queued');
        } else {
          const patch = command.action === 'cancel' ? { state: running ? 'cancelling' : 'cancelled' } :
            command.action === 'pause' ? { state: 'paused' } : command.action === 'dismiss' ? { dismissed: true } :
              { state: 'queued', attempts: 0, dismissed: false, reason: undefined };
          // A manual pause/resume cannot bring forward a Telegram FloodWait.
          if (command.action === 'resume' && entry.root.waitUntil > now()) {
            patch.state = entry.root.reason === 'rate_limited' ? 'waiting_telegram' : 'waiting_connector';
          }
          saved = await commit(entry, patch);
        }
      } catch (failure) {
        if (!(failure instanceof IntegrityError) || closed) throw failure;
        integrityFailed(entry, failure);
        return error('conflict', 409);
      }
      if (!saved) return error('capacity', 409);
      if (running && ['pause', 'cancel'].includes(command.action)) execution.controller.abort(new Error('Inventory stopped.'));
    }
    schedule();
    return operationReply({ operation: summary(entry) });
  }

  // Maintenance, for the operator only (never reachable over HTTP): bytes by kind and, for a rollback to a v1
  // reader, an export of a v2 operation in the v1 format.
  async function report() {
    const roots = new Map([...records].filter(([, entry]) => !entry.legacy).map(([id, entry]) => [id, entry.root]));
    const usage = await accountBytes(base, roots);
    const totals = { reachable: 0, orphan: 0, retained: 0, temporary: 0, orphanFiles: 0 };
    for (const row of usage.values()) for (const key of Object.keys(totals)) totals[key] += row[key];
    let legacy = 0;
    for (const filename of await readdir(dir)) if (/\.enc$/.test(filename)) legacy += (await stat(join(dir, filename))).size;
    return { ...totals, legacy, operations: records.size, unreadable: unreadable.size,
      statuses: [...records.values()].reduce((map, entry) => ({ ...map, [entry.status]: (map[entry.status] ?? 0) + 1 }), {}) };
  }

  // Rebuilds the v1 record of a v2 operation, proves that it shows the same pages and summary, and only then
  // writes it as `<id>.enc` (keeping an existing v1 file under a private name). The operation becomes
  // read-only in v2 (owner: v1) so that the two formats never both accept writes. Refuses whatever v1 cannot hold.
  async function exportLegacy(id) {
    const entry = records.get(id);
    // Only a run that is not reading: an export never interrupts or races a page in progress.
    if (!entry || entry.legacy || entry.status !== 'ok' || execution?.id === id ||
        (activeStates.has(entry.root.state) && entry.root.state !== 'queued')) {
      return { ok: false, reason: 'not_exportable' };
    }
    const root = entry.root;
    const total = displayPages(root);
    if (total > v1Limits.pages) return { ok: false, reason: 'page_limit' };
    // The v1 record holds every stored page in one envelope; well past its limit there is no need to read them.
    const segmentBytes = live(root).reduce((sum, gen) => sum + gen.bytes, 0);
    if (segmentBytes > 2 * v1Limits.recordBytes) return { ok: false, reason: 'record_bytes' };
    if (!await fits(null, Math.min(segmentBytes, v1Limits.recordBytes) + 4096)) return { ok: false, reason: 'capacity' };
    const raw = [];
    const files = filesOf(id);
    const scope = physicalScope(root);
    const opened = [];
    for (const gen of live(root)) {
      const view = await viewFor(root, gen);
      opened.push(view);
      for (let ordinal = 1; ordinal <= gen.pages; ordinal++) {
        const manifest = await files.readManifest(scope, gen.generation, ordinal, view.digests.get(ordinal));
        raw.push((await files.readSegment(scope, gen.generation, ordinal, manifest.value.segment.digest)).value);
      }
    }
    const baselineIds = root.baseline ? [...opened[0].ids] : [];
    const candidateView = root.candidate ? opened.at(-1) : null;
    const reconciling = Boolean(root.baseline && root.candidate);
    const allIds = [...new Set([...baselineIds, ...(candidateView ? candidateView.ids : [])])];
    const record = { schema: 1, id, runId: root.runId, origin: root.origin, scopeId: root.scopeId, topicId: root.topicId,
      channelId: root.channelId, state: root.state, coverage: root.coverage, version: root.version, createdAt: root.createdAt,
      updatedAt: root.updatedAt, waitUntil: root.waitUntil, reason: root.reason, attempts: root.attempts, dismissed: root.dismissed,
      cursor: root.cursor, prior: root.prior, pages: raw, ids: allIds,
      visited: candidateView ? [...candidateView.ids] : reconciling ? [] : baselineIds,
      seen: candidateView ? [...candidateView.cursors] : [],
      ...(reconciling && { reconciling: true, base: root.baseline.pages }),
      ...(root.pinned && { confirmedIds: baselineIds }) };
    if (root.pinned && !reconciling) record.ids = baselineIds;
    const text = JSON.stringify(record);
    if (Buffer.byteLength(text) > v1Limits.recordBytes - 4096) return { ok: false, reason: 'record_bytes' };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const { view: _v, storage: _s, ...expected } = summary(entry);
    if (!same(JSON.parse(JSON.stringify(summaryV1(record))), JSON.parse(JSON.stringify(expected)))) return { ok: false, reason: 'verification' };
    for (let index = 0; index < total; index++) {
      if (!same(projectedV1(record, index), await pageAt(root, index))) return { ok: false, reason: 'verification' };
    }
    const store = legacyStore(config, dir, id);
    const { rename } = await import('node:fs/promises');
    const current = join(dir, id + '.enc');
    const existing = await readFile(current).catch(() => null);
    if (existing) await rename(current, join(dir, '.' + id + '.pre-export.' + digestOf(existing).slice(0, 16)));
    await store.write(text);
    const sealed = await readFile(current);
    await commit(entry, { owner: 'v1', migratedFrom: { format: 1, digest: digestOf(sealed), at: root.version + 1 } });
    entry.status = 'read_only';
    return { ok: true, bytes: sealed.length };
  }


  // ---- Incremental reads (Foundation III-F) -------------------------------------------------------------
  //
  // A delta extends the confirmed baseline of a publications scope with the posts published after its frontier.
  // Semantics of the fields kept in the root:
  //   frontier.through  the highest message ID durably confirmed for this baseline (by the full traversal or the
  //                     last completed delta). Message IDs grow with every new post in a channel but have gaps
  //                     (deletions, other topics): the frontier is a bound, never a count.
  //   delta.base        the baseline watermark it extends (runId, generation, head). `head` is the digest chain of
  //                     the baseline's pages, not a message ID.
  //   delta.prev        the delta before it on the same base (null for the first): deltas apply in this order.
  //   delta.after       the frontier when it started; delta.through the frontier it confirmed.
  // Topic pages come newest first with strictly decreasing IDs (`topicPageRows` refuses anything else), so the
  // read can stop at the first page that reaches a post at or below `after`: every newer post was on an earlier
  // page. A page that breaks that order, a repeated cursor or an invalid cursor restarts the delta from the
  // frontier (nothing it read is kept); repeated failures leave the scope needing a full traversal. Up to
  // `deltaOverlap` older posts on the stopping page are re-read as revisions (recent edits). A delta never
  // reports anything about posts it did not see: absence in a delta means nothing.
  const newestOf = (ids, rows = []) => {
    let newest = 0;
    for (const id of ids) if (id > newest) newest = id;
    for (const row of rows) if (row.id > newest) newest = row.id;
    return newest;
  };
  function deltaReset(root) {
    return { patch: { sync: undefined, deltas: undefined, frontier: undefined, syncResult: undefined },
      retire: [root.sync?.gen, ...(root.deltas ?? []).map(delta => delta.gen)].filter(Boolean) };
  }
  const syncable = entry => entry && !entry.legacy && entry.status === 'ok' && allowed(entry) && entry.root.topicId !== undefined &&
    entry.root.state === 'completed' && entry.root.baseline?.complete && !entry.root.candidate;

  async function startSync(entry, { overlap = limits.deltaOverlap } = {}) {
    const root = entry.root;
    if (root.sync) return { state: root.sync.state, delta: root.sync.id };
    const base = watermarkOf(root.baseline);
    const deltas = (root.deltas ?? []).filter(delta => sameBase(delta.base, base));
    let after = root.frontier?.through;
    if (!Number.isSafeInteger(after) || after < 0) after = newestOf((await viewFor(root, root.baseline)).ids);
    const generation = await nextGenerationFor(root.id, root);
    const id = randomUUID();
    const sync = { id, base, prev: deltas.at(-1)?.id ?? null, after, overlap: Math.max(0, Math.min(200, overlap)), cursor: null,
      gen: emptyGeneration(generation, id), state: 'queued', attempts: 0, restarts: 0, newest: after, lowest: null,
      added: 0, revisited: 0, requestedAt: now(), updatedAt: now() };
    if (!await commit(entry, { sync, nextGeneration: generation + 1 })) return { refused: 'capacity' };
    return { state: 'queued', delta: id };
  }

  // Reader-side schedule (off by default): when a completed scope is due for a delta or a full traversal.
  function autonomousDue(entry) {
    if (autoSync.mode !== 'enabled' || !syncable(entry) || entry.root.sync || !syncScopes(scopeOfRoot(entry.root))) return null;
    const last = Math.max(entry.root.frontier?.at ?? 0, entry.root.syncResult?.at ?? 0, entry.root.baseline.complete.at);
    return Math.min(last + autoSync.intervalMs, entry.root.baseline.complete.at + autoSync.fullEveryMs);
  }
  async function autonomous() {
    if (autoSync.mode !== 'enabled') return;
    for (const entry of records.values()) {
      const due = autonomousDue(entry);
      if (due === null || due > now()) continue;
      // A full traversal is due weekly: it is the only evidence that can show removals.
      if (entry.root.syncResult?.needsFull || entry.root.baseline.complete.at + autoSync.fullEveryMs <= now()) await retry(entry);
      else await startSync(entry);
      return;
    }
  }

  async function applySync(entry, result) {
    const root = entry.root;
    const sync = root.sync;
    const end = (state, reason, extra = {}) => commit(entry, { sync: undefined,
      syncResult: { state, reason, delta: sync.id, at: now(), ...extra } }, [sync.gen]);
    const restart = async reason => {
      if (sync.restarts >= 2) return end('failed', 'reconciliation_required', { cause: reason, needsFull: true });
      const generation = await nextGenerationFor(root.id, root);
      return commit(entry, { nextGeneration: generation + 1, sync: { ...sync, cursor: null, gen: emptyGeneration(generation, sync.id),
        state: 'queued', restarts: sync.restarts + 1, fetchedPages: 0, newest: sync.after, lowest: null, added: 0, revisited: 0, reason,
        updatedAt: now() } }, [sync.gen]);
    };
    if (transient.has(result.state)) {
      const attempts = sync.attempts + 1;
      if (result.state === 'rate_limited' && result.retryAt > now()) {
        return commit(entry, { sync: { ...sync, state: 'waiting_telegram', waitUntil: result.retryAt, reason: 'rate_limited', updatedAt: now() } });
      }
      if (attempts <= 8) return commit(entry, { sync: { ...sync, attempts, state: 'waiting_connector',
        waitUntil: now() + Math.min(30_000, 1000 * 2 ** (attempts - 1)), reason: result.state === 'busy' ? 'busy' : 'connector_unavailable',
        updatedAt: now() } });
      return end('failed', 'connector_unavailable');
    }
    if (blocked.has(result.state) || result.state === 'forum_unavailable') return end('blocked', result.state);
    if (reconciliation.has(result.state)) return restart(result.state);
    const forum = result.state === 'forum_page' && forumResponse('forum_page', result.forum);
    if (!forum || forum.channelId !== root.scopeId || forum.topicId !== root.topicId) return restart('forum_changed');
    const view = await viewFor(root, sync.gen);
    if (forum.next && (view.cursors.has(forum.next) || forum.next === sync.cursor)) return restart('repeated_page');
    const posts = forum.posts;
    let lowest = sync.lowest;
    for (const post of posts) {
      // Strictly decreasing across the whole read: anything else means the order assumption does not hold.
      if (lowest !== null && post.id >= lowest) return restart('order');
      lowest = post.id;
    }
    const newer = posts.filter(post => post.id > sync.after && !view.ids.has(post.id));
    const older = posts.filter(post => post.id <= sync.after);
    const crossing = older.length > 0 || !forum.next;
    const revisions = older.slice(0, Math.max(0, sync.overlap - sync.revisited)).filter(post => !view.ids.has(post.id));
    const rows = [...newer, ...revisions];
    const fetchedPages = (sync.fetchedPages ?? sync.gen.pages) + 1;
    if (!crossing && fetchedPages >= limits.deltaPages) return end('failed', 'reconciliation_required', { cause: 'page_limit', needsFull: true });
    let gen = sync.gen;
    let appended = null;
    if (rows.length) {
      appended = await appendPage(entry, { state: 'forum_page', forum: { ...forum, next: null, posts: rows } }, forum, sync.gen);
      if (!appended) return end('failed', 'storage_limit');
      gen = appended.gen;
    }
    await failpoint('sync_page_written');
    const newest = newestOf([], [...newer, { id: sync.newest }]);
    const progress = { added: sync.added + newer.length, revisited: sync.revisited + revisions.length };
    let saved;
    if (crossing) {
      const completed = { id: sync.id, base: sync.base, prev: sync.prev, after: sync.after, through: newest, gen,
        pages: gen.pages, rows: gen.rows, ...progress, completedAt: now() };
      const kept = [...(root.deltas ?? []).filter(delta => sameBase(delta.base, sync.base)), completed];
      const dropped = kept.slice(0, Math.max(0, kept.length - limits.deltas));
      saved = await commit(entry, { sync: undefined, deltas: kept.slice(-limits.deltas),
        frontier: { through: newest, at: now(), delta: sync.id },
        syncResult: { state: 'completed', delta: sync.id, at: now(), added: progress.added } }, dropped.map(delta => delta.gen));
    } else {
      saved = await commit(entry, { sync: { ...sync, gen, fetchedPages, cursor: forum.next, attempts: 0, state: 'queued', newest, lowest, ...progress,
        reason: undefined, updatedAt: now() } });
    }
    if (saved && appended) appended.commitView();
    return saved || end('failed', 'storage_limit');
  }

  const scopeOfRoot = root => root.topicId !== undefined ?
    { kind: 'publications', origin: root.origin, channelId: root.scopeId, topicId: root.topicId } :
    { kind: 'directory', origin: root.origin, channelId: root.scopeId };

  async function genPage(root, gen, ordinal) {
    const files = filesOf(root.id);
    const scope = physicalScope(root);
    const view = await viewFor(root, gen);
    const manifest = await files.readManifest(scope, gen.generation, ordinal, view.digests.get(ordinal));
    return (await files.readSegment(scope, gen.generation, ordinal, manifest.value.segment.digest)).value;
  }

  // Delta evidence (format rhea-inventory-delta-v1): one page of a completed delta of the current baseline. It is
  // never a traversal: it can add or update occurrences and says nothing about posts it did not observe.
  async function deltaEvidence(id, { delta, page = 0 } = {}) {
    const entry = records.get(id);
    const root = entry?.root;
    if (!entry || entry.legacy || entry.status !== 'ok' || !root.baseline?.complete || !allowed(entry) || root.topicId === undefined) return null;
    const base = watermarkOf(root.baseline);
    const found = (root.deltas ?? []).find(item => item.id === delta && sameBase(item.base, base));
    if (!found) return null;
    if (!Number.isSafeInteger(page) || page < 0 || page >= Math.max(1, found.pages)) return null;
    const stored = found.pages ? await genPage(root, found.gen, page + 1) : null;
    const occurrences = (stored ? rowsOf(stored) : []).map(row => ({ origin: root.origin, channelId: root.scopeId, topicId: root.topicId,
      messageId: row.id, kind: row.kind, ...(row.filename && { filename: row.filename }), ...(row.sizeBytes !== undefined && { sizeBytes: row.sizeBytes }),
      ...(row.albumId && { albumId: row.albumId }), ...(row.replyToId && { replyToId: row.replyToId }) }));
    return { format: 'rhea-inventory-delta-v1', kind: 'delta', scope: scopeOfRoot(root), base, deltaId: found.id, prev: found.prev,
      range: { after: found.after, through: found.through }, count: found.rows, added: found.added, pages: found.pages, page,
      next: page + 1 < found.pages ? page + 1 : null, completedAt: found.completedAt, occurrences };
  }

  // Owner-facing state of incremental reads, without titles, filenames or cursors.
  function syncStatus(id) {
    const entry = records.get(id);
    if (!entry || entry.legacy || !allowed(entry)) return null;
    const root = entry.root;
    const base = root.baseline?.complete ? watermarkOf(root.baseline) : null;
    return { id, scope: scopeOfRoot(root), incremental: root.topicId !== undefined,
      fullCompletedAt: root.baseline?.complete?.at ?? null,
      frontierAt: root.frontier?.at ?? null,
      sync: root.sync ? { state: root.sync.state, reason: root.sync.reason ?? null, pages: root.sync.gen.pages, waitUntil: root.sync.waitUntil ?? null } : null,
      last: root.syncResult ?? null,
      deltas: (root.deltas ?? []).filter(delta => sameBase(delta.base, base)).map(delta => ({ deltaId: delta.id, pages: delta.pages,
        count: delta.rows, added: delta.added, completedAt: delta.completedAt })),
      policy: autoSync.mode, nextDue: autonomousDue(entry) };
  }

  async function synchronize(id, options) {
    const entry = records.get(id);
    if (!entry || entry.legacy || !allowed(entry)) return { refused: 'not_found' };
    if (entry.root.topicId === undefined) return { refused: 'full_only' };
    if (!syncable(entry)) return { refused: entry.root.candidate ? 'full_in_progress' : 'not_completed' };
    const started = await startSync(entry, options);
    schedule();
    return started;
  }

  // The evidence contract for the collection index (Convergence): the last completed traversal of one scope,
  // read from its confirmed generation only, one stored page at a time so a large scope is never held in
  // memory. A candidate, a consolidated baseline or a partial run never produces evidence. `watermark`
  // identifies the traversal: applying the same evidence twice is a no-op, and a page requested with a
  // watermark that is no longer the confirmed one answers `stale` instead of mixing two traversals. An
  // occurrence present in an older watermark of the same scope and absent from a complete newer one is a
  // tombstone candidate. The caller must check current access to the scope (`forumaccess`) before using it.
  async function evidence(id, { page = 0, watermark } = {}) {
    const entry = records.get(id);
    const root = entry?.root;
    if (!entry || entry.legacy || entry.status !== 'ok' || !root.baseline?.complete || !allowed(entry)) return null;
    const gen = root.baseline;
    const current = { runId: gen.complete.runId, generation: gen.generation, head: gen.head, completedAt: gen.complete.at };
    if (watermark && (watermark.runId !== current.runId || watermark.generation !== current.generation ||
        watermark.head !== current.head)) return { stale: true, watermark: current };
    if (!Number.isSafeInteger(page) || page < 0 || page >= Math.max(1, gen.pages)) return null;
    const stored = gen.pages ? await pageAt({ ...root, candidate: null }, page) : null;
    const occurrences = (stored ? rowsOf(stored) : []).map(row => root.topicId === undefined ?
      { origin: root.origin, channelId: root.scopeId, topicId: row.id, title: row.title } :
      { origin: root.origin, channelId: root.scopeId, topicId: root.topicId, messageId: row.id, kind: row.kind,
        ...(row.filename && { filename: row.filename }), ...(row.sizeBytes !== undefined && { sizeBytes: row.sizeBytes }),
        ...(row.albumId && { albumId: row.albumId }), ...(row.replyToId && { replyToId: row.replyToId }) });
    return { format: 'rhea-inventory-evidence-v2', scope: { origin: root.origin, channelId: root.scopeId,
      ...(root.topicId !== undefined ? { topicId: root.topicId, kind: 'publications' } : { kind: 'directory' }) },
    watermark: current, coverage: gen.rows ? 'verified' : 'empty', count: gen.rows, pages: gen.pages, page,
    next: page + 1 < gen.pages ? page + 1 : null, occurrences };
  }

  // Discovery for the evidence gateway: operations whose confirmed generation is a completed traversal, with
  // their scope, watermark and counts only (no titles, cursors or rows). `scopes` limits it to approved scopes.
  function evidenceIndex(approved = () => false) {
    const rows = [];
    for (const entry of records.values()) {
      const root = entry.root;
      if (entry.legacy || entry.status !== 'ok' || !allowed(entry) || !root.baseline?.complete) continue;
      const scope = root.topicId !== undefined ?
        { kind: 'publications', origin: root.origin, channelId: root.scopeId, topicId: root.topicId } :
        { kind: 'directory', origin: root.origin, channelId: root.scopeId };
      if (!approved(scope)) continue;
      const gen = root.baseline;
      const base = watermarkOf(gen);
      const deltas = (root.deltas ?? []).filter(delta => sameBase(delta.base, base));
      rows.push({ operationId: root.id, scope, coverage: gen.rows ? 'verified' : 'empty', watermark: base,
        pages: gen.pages, count: gen.rows, inProgress: Boolean(root.candidate?.pages),
        // Completed deltas of this watermark, oldest first: identities and counts only.
        ...(deltas.length && { deltas: deltas.map(delta => ({ deltaId: delta.id, prev: delta.prev, pages: delta.pages,
          count: delta.rows, completedAt: delta.completedAt })) }) });
    }
    return rows.sort((a, b) => a.operationId.localeCompare(b.operationId));
  }

  // Files that no committed root references, in operations whose state is known: candidates for approved
  // maintenance. Operations that are unreadable, read-only for review (blocked, integrity failure, exported) or
  // served from v1 are left out, so evidence is never removed while it is being examined.
  async function pruneCandidates() {
    const candidates = [];
    let folders = [];
    try {
      folders = await readdir(base, { withFileTypes: true });
    } catch (failure) {
      if (failure.code !== 'ENOENT') throw failure;
    }
    for (const folder of folders) {
      const id = folder.name;
      const path = join(base, id);
      if (!folder.isDirectory() || !operationId(id) || unreadable.has(id)) continue;
      const entry = records.get(id);
      const names = await readdir(path, { withFileTypes: true });
      if (!entry) {
        // A build that never committed a root (an interrupted migration): nothing in it was ever confirmed.
        if (names.some(item => item.name === 'root.enc')) continue;
        for (const item of await readdir(path, { recursive: true, withFileTypes: true })) {
          if (item.isFile()) candidates.push({ id, path: relative(base, join(item.parentPath, item.name)),
            bytes: (await stat(join(item.parentPath, item.name))).size });
        }
        continue;
      }
      if (entry.legacy || entry.status !== 'ok') continue;
      const keep = new Map(heldGenerations(entry.root).map(gen => ['g' + gen.generation, gen]));
      for (const child of names) {
        const at = join(path, child.name);
        if (!child.isDirectory()) {
          if (child.name !== 'root.enc') candidates.push({ id, path: relative(base, at), bytes: (await stat(at)).size });
          continue;
        }
        const gen = keep.get(child.name);
        for (const file of await readdir(at)) {
          const match = /^([pmk])(\d{6})\.enc$/.exec(file);
          const ordinal = match && Number(match[2]);
          if (gen && match && ordinal <= gen.pages && (match[1] !== 'k' || ordinal <= gen.checkpoints.length * checkpointEvery)) continue;
          candidates.push({ id, path: relative(base, join(at, file)), bytes: (await stat(join(at, file))).size });
        }
      }
    }
    candidates.sort((a, b) => a.path.localeCompare(b.path));
    return { candidates, bytes: candidates.reduce((sum, row) => sum + row.bytes, 0),
      token: digestOf(Buffer.from(JSON.stringify(candidates))) };
  }

  // Removes exactly the reviewed candidates: the caller passes the token of a candidate list it inspected; the
  // list is computed again under the lock and nothing is removed if it changed. Empty folders left behind go too.
  async function prune(token) {
    const current = await pruneCandidates();
    if (!token || token !== current.token) return { removed: 0, refused: 'candidates_changed' };
    for (const row of current.candidates) await rm(join(base, row.path), { force: true });
    for (const row of current.candidates) {
      for (let folder = dirname(join(base, row.path)); folder !== base; folder = dirname(folder)) {
        if ((await readdir(folder).catch(() => [null])).length) break;
        await rm(folder, { recursive: true, force: true });
      }
    }
    extraBytes = Math.max(0, extraBytes - current.bytes);
    console.warn('[rhea-telegram] inventory maintenance removed unreferenced files', { files: current.candidates.length, bytes: current.bytes });
    return { removed: current.bytes, files: current.candidates.length };
  }

  return {
    start: () => serially(async () => { await load(); schedule(); }),
    async handle(request, url) {
      const query = request.method === 'GET' && operationQuery(url.searchParams);
      const command = request.method === 'POST' && !url.search && /^application\/json(?:[; ]|$)/i.test(request.headers.get('Content-Type') ?? '') &&
        operationCommand(await boundedTelegramJson(request, 1024).catch(() => null));
      if (!(query || command)) return error('invalid_request', 400);
      return serially(async () => {
        await load();
        schedule();
        if (query) return get(query);
        mutationTimes = mutationTimes.filter(time => now() - time < 60_000);
        if (mutationTimes.length >= 60) return error('rate_limited', 429);
        mutationTimes.push(now());
        return change(command);
      }).catch(() => error('unavailable', 503));
    },
    maintenance: {
      report: () => serially(async () => { await load(); return report(); }),
      exportLegacy: id => serially(async () => { await load(); return exportLegacy(id); }),
      preflight: () => serially(async () => { await load(); return preflight(); }),
      evidence: (id, options) => serially(async () => { await load(); return evidence(id, options); }),
      evidenceIndex: approved => serially(async () => { await load(); return evidenceIndex(approved); }),
      deltaEvidence: (id, options) => serially(async () => { await load(); return deltaEvidence(id, options); }),
      synchronize: (id, options) => serially(async () => { await load(); return synchronize(id, options); }),
      syncStatus: id => serially(async () => { await load(); return syncStatus(id); }),
      pruneCandidates: () => serially(async () => { await load(); return pruneCandidates(); }),
      prune: ({ token } = {}) => serially(async () => { await load(); return prune(token); }),
    },
    stop() {
      closed = true;
      clearTimeout(timer);
      execution?.controller.abort(new Error('Reader stopped.'));
      return serially(() => {
        if (directoryFd !== undefined) closeSync(directoryFd);
        directoryFd = undefined;
      });
    },
  };
}
