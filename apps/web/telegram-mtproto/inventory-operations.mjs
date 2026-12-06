import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { boundedTelegramJson } from '../src/rhea/library/telegram-contract.mjs';
import { forumResponse } from '../src/rhea/library/forum-contract.mjs';
import { activeStates, operationCommand, operationId, operationQuery, operationReply } from '../src/rhea/operations/contract.mjs';
import { actionsFor, generationsOfV1, legacyStore, projectedV1, rowsOf, summaryV1, v1Limits } from './inventory-legacy.mjs';
import { accountBytes, checkpointEvery, digestOf, ensureDirectory, generationDir, IntegrityError, maxRootBytes,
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
};
const transient = new Set(['busy', 'rate_limited', 'unavailable']);
const blocked = new Set(['disconnected', 'expired', 'not_allowed', 'forum_disabled']);
const reconciliation = new Set(['forum_cursor_invalid', 'forum_changed']);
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

export function inventoryOperations(config, readPage, { now = Date.now, minDelay = 200, limits: overrides,
  failpoint = async () => {}, freeBytes } = {}) {
  const limits = { ...inventoryLimits, ...overrides };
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
  const generationBytes = root => live(root).reduce((sum, gen) => sum + gen.bytes, 0);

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
    const keep = new Set(live(next).map(gen => gen.generation));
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
  async function writeGeneration(root, gen, pages, cursors = []) {
    const files = filesOf(root.id);
    const scope = physicalScope(root);
    const seen = new Set();
    let block = [];
    for (const [index, page] of pages.entries()) {
      const ordinal = index + 1;
      const ids = [...new Set(rowsOf(page).map(row => row.id))].filter(id => !seen.has(id));
      ids.forEach(id => seen.add(id));
      const node = { generation: gen.generation, ordinal, runId: gen.runId, prev: gen.head, next: cursors[index] ?? null,
        ids, rows: rowsOf(page).length };
      const boundary = ordinal % checkpointEvery === 0;
      const written = await files.writePage(scope, gen.generation, ordinal, page, node, boundary && (digest => ({
        generation: gen.generation, through: ordinal, manifests: [...block.map(item => item.digest), digest],
        ids: [...block.flatMap(item => item.ids), ...ids], cursors: [...block.map(item => item.next), node.next].filter(Boolean) })));
      block = boundary ? [] : [...block, { digest: written.manifest.digest, ids, next: node.next }];
      gen = { ...gen, pages: ordinal, rows: gen.rows + ids.length, empty: gen.empty + (rowsOf(page).length ? 0 : 1),
        bytes: gen.bytes + written.bytes, head: written.manifest.digest,
        checkpoints: boundary ? [...gen.checkpoints, written.checkpoint.digest] : gen.checkpoints };
      await failpoint('generation_page');
    }
    return gen;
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

  async function load() {
    if (closed) throw new Error('Inventory writer stopped.');
    if (loaded) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    claimDirectory();
    extraBytes = 0;
    // v2 roots first: they decide which v1 records are already migrated.
    await ensureDirectory(base);
    await removeTemporaries(base);
    const roots = new Map();
    for (const item of await readdir(base, { withFileTypes: true })) {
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
    // An export for a rollback that did not happen (the v1 file is unchanged): v2 resumes ownership.
    for (const entry of records.values()) {
      if (entry.status !== 'ok' || entry.root.owner !== 'v1') continue;
      await commit(entry, { owner: undefined, migratedFrom: { ...entry.root.migratedFrom, at: entry.root.version + 1 } });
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
    const orphaned = rows.some(entry => elapsedStates.has(entry.root.state));
    if (!pending.length && !orphaned) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const next = orphaned ? now() : Math.min(...pending.map(entry => entry.root.waitUntil ?? now()));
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
  async function appendPage(entry, page, forum) {
    const root = entry.root;
    const gen = root.candidate;
    const ordinal = gen.pages + 1;
    const view = await viewFor(root, gen);
    const earlier = root.baseline ? (await viewFor(root, root.baseline)).ids : null;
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
      // Nothing is committed: the root still names the previous page. The run stops as Partial.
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
        union: record.candidate.rows, candidate: emptyGeneration(generation, record.runId), nextGeneration: generation + 1 });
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
        const patch = done ?
          { baseline: { ...candidate, complete: { runId: record.runId, at: now() } }, candidate: null, pinned: true,
            union: candidate.rows } :
          { candidate, union: record.union + appended.added };
        const coverage = forum.next ? 'partial' : candidate.rows ? 'verified' : 'empty';
        if (await commit(entry, { channelId: forum.channelId, cursor: forum.next, attempts: 0, ...patch,
          state: forum.next ? 'queued' : 'completed', coverage, prior: forum.next ? record.prior : undefined, reason: undefined,
        }, done ? [record.baseline] : [])) {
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
    const pages = [];
    for (let index = 0; index < total; index++) pages.push(await pageAt(root, index));
    const shown = pages.filter(page => rowsOf(page).length);
    const baselinePages = prior && pages.slice(0, prior.pages).filter(page => rowsOf(page).length).length;
    let nextGeneration = await nextGenerationFor(root.id, root);
    let baseline = null;
    if (shown.length) {
      const only = root.baseline && !root.candidate ? root.baseline : !root.baseline && root.candidate ? root.candidate : null;
      if (only && !only.empty) baseline = only;
      else {
        const estimate = shown.reduce((sum, page) => sum + Buffer.byteLength(JSON.stringify(page)) + 1024, 0);
        if (!await fits(entry, estimate)) return false;
        // A consolidated baseline mixes a confirmed result with unfinished evidence: it is not a completed traversal.
        baseline = await writeGeneration(root, emptyGeneration(nextGeneration++, runId), shown);
        await failpoint('consolidated');
      }
    }
    const patch = { ...reset, prior: prior && { ...prior, pages: baselinePages },
      ...(baseline ?
        { baseline, pinned: true, union: baseline.rows, coverage: 'partial',
          candidate: emptyGeneration(nextGeneration, runId), nextGeneration: nextGeneration + 1 } :
        { baseline: null, candidate: emptyGeneration(nextGeneration, runId), nextGeneration: nextGeneration + 1,
          pinned: false, union: 0, channelId: undefined, coverage: 'not_queried' }) };
    return commit(entry, patch, live(root));
  }

  async function advance() {
    const job = await serially(async () => {
      if (execution || closed) return;
      for (const entry of records.values()) {
        if (entry.status !== 'ok' || !elapsedStates.has(entry.root.state)) continue;
        const state = entry.root.state === 'cancelling' ? 'cancelled' : 'interrupted';
        if (!await commit(entry, { state, reason: 'connector_unavailable' })) throw new Error('Inventory storage limit.');
      }
      // Give other scopes a turn between pages.
      const entry = [...records.values()].filter(row => row.status === 'ok' && allowed(row) &&
        ['queued', 'waiting_connector', 'waiting_telegram'].includes(row.root.state) && !(row.root.waitUntil > now()))
        .sort((a, b) => a.root.updatedAt - b.root.updatedAt)[0];
      if (!entry) return;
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
    const { cursor, topicId, origin } = entry.root;
    try {
      const result = await readPage(topicId === undefined ? 'forumtopics' : 'forumpage',
        { cursor, ...(topicId !== undefined && { topicId }), ...(origin === 'backup' && { scope: 'backup' }) },
        controller.signal).catch(() => ({ state: 'unavailable' }));
      await failpoint('read_returned');
      await serially(async () => {
        try {
          if (closed) return;
          const saved = entry.root.state === 'cancelling' ? await commit(entry, { state: 'cancelled' }) :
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
      const operation = () => entry.legacy ? { ...summaryV1(entry.legacy), actions: [], view: 'v1',
        storage: { status: entry.status, format: 1 } } : summary(entry);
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
      { ...summaryV1(entry.legacy), actions: [], view: 'v1', storage: { status: entry.status, format: 1 } } : summary(entry)),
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
        return operationReply({ operation: entry.legacy ? { ...summaryV1(entry.legacy), actions: [], view: 'v1',
          storage: { status: entry.status, format: 1 } } : summary(entry) });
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
    if (!entry || entry.legacy || entry.status !== 'ok' || activeStates.has(entry.root.state) && entry.root.state !== 'queued') {
      return { ok: false, reason: 'not_exportable' };
    }
    const root = entry.root;
    const total = displayPages(root);
    if (total > v1Limits.pages) return { ok: false, reason: 'page_limit' };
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

  // The evidence contract for the collection index (Convergence): the last completed traversal of one scope,
  // read from its confirmed generation only. A candidate, a consolidated baseline or a partial run never
  // produces evidence. `watermark` identifies the traversal, so applying the same evidence twice is a no-op;
  // an occurrence present in an older watermark of the same scope and absent here is a tombstone candidate.
  async function evidence(id) {
    const entry = records.get(id);
    const root = entry?.root;
    if (!entry || entry.legacy || entry.status !== 'ok' || !root.baseline?.complete || !allowed(entry)) return null;
    const gen = root.baseline;
    const occurrences = [];
    for (let index = 0; index < gen.pages; index++) {
      const page = await pageAt({ ...root, candidate: null }, index);
      for (const row of rowsOf(page)) {
        occurrences.push(root.topicId === undefined ?
          { origin: root.origin, channelId: root.scopeId, topicId: row.id, title: row.title } :
          { origin: root.origin, channelId: root.scopeId, topicId: root.topicId, messageId: row.id, kind: row.kind,
            ...(row.filename && { filename: row.filename }), ...(row.sizeBytes !== undefined && { sizeBytes: row.sizeBytes }),
            ...(row.albumId && { albumId: row.albumId }), ...(row.replyToId && { replyToId: row.replyToId }) });
      }
    }
    return { format: 'rhea-inventory-evidence-v1', scope: { origin: root.origin, channelId: root.scopeId,
      ...(root.topicId !== undefined ? { topicId: root.topicId, kind: 'publications' } : { kind: 'directory' }) },
    watermark: { runId: gen.complete.runId, generation: gen.generation, head: gen.head, completedAt: gen.complete.at },
    coverage: gen.rows ? 'verified' : 'empty', count: occurrences.length, occurrences };
  }

  // Approved maintenance only: removes files that no committed root references (orphans and temporaries) in
  // operations whose root is readable. Live and retained generations, unreadable operations and v1 files are
  // never touched. Returns the bytes removed.
  async function prune() {
    let removed = 0;
    for (const [id, entry] of records) {
      if (entry.legacy) continue;
      const root = entry.root;
      const folder = filesOf(id).root;
      const keep = new Map(live(root).map(gen => ['g' + gen.generation, gen]));
      for (const child of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        const path = join(folder, child.name);
        if (!child.isDirectory()) {
          if (child.name === 'root.enc') continue;
          removed += (await stat(path)).size;
          await rm(path, { force: true });
          continue;
        }
        const gen = keep.get(child.name);
        for (const file of await readdir(path)) {
          const match = /^([pmk])(\d{6})\.enc$/.exec(file);
          const ordinal = match && Number(match[2]);
          if (gen && match && ordinal <= gen.pages && (match[1] !== 'k' || ordinal <= gen.checkpoints.length * checkpointEvery)) continue;
          removed += (await stat(join(path, file))).size;
          await rm(join(path, file), { force: true });
        }
        if (!gen) await rm(path, { recursive: true, force: true });
      }
    }
    extraBytes = Math.max(0, extraBytes - removed);
    return { removed };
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
      evidence: id => serially(async () => { await load(); return evidence(id); }),
      prune: ({ approved } = {}) => serially(async () => {
        if (approved !== true) return { removed: 0, refused: 'approval_required' };
        await load();
        return prune();
      }),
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
