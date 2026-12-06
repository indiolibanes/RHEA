// Test fixture: the format-1 inventory reader exactly as released (main before Foundation II-E), used to write
// real v1 records for migration tests and to act as the v1 reader after a rollback. Not used by the service.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { boundedTelegramJson } from '../../src/rhea/library/telegram-contract.mjs';
import { forumResponse } from '../../src/rhea/library/forum-contract.mjs';
import { activeStates, operationCommand, operationId, operationQuery, operationReply,
  recoverableStates } from '../../src/rhea/operations/contract.mjs';
import { sessionStore } from '../session-store.mjs';

const maxRecords = 96;
const maxRecordBytes = 4 * 1024 * 1024;
const maxStoreBytes = 24 * 1024 * 1024;
const maxPages = 2048;
const transient = new Set(['busy', 'rate_limited', 'unavailable']);
const blocked = new Set(['disconnected', 'expired', 'not_allowed', 'forum_disabled']);
const reconciliation = new Set(['forum_cursor_invalid', 'forum_changed']);
const scopeFor = ({ origin, topicId }) => origin + ':' + (topicId ?? 'topics');
const elapsedStates = new Set(['running', 'cancelling']);
const error = (code, status) => operationReply({ error: code }, status);

const rowsOf = page => page.forum.posts ?? page.forum.topics;

// What a stored page shows. Before an unfinished replacement traversal (`base`), pages are filtered by the last
// completed traversal; after it, a page adds only records that the earlier pages lack. Once a replacement
// completes, its pages are the whole result and nothing is filtered.
function projected(record, index) {
  const page = record.pages[index];
  const base = record.reconciling ? record.base ?? 0 : 0;
  const confirmed = record.confirmedIds && (!record.reconciling || index < base) && new Set(record.confirmedIds);
  const earlier = record.reconciling && index >= base &&
    new Set(record.pages.slice(0, base).flatMap(item => rowsOf(item).map(row => row.id)));
  if (!confirmed && !earlier) return page;
  const key = page.forum.posts ? 'posts' : 'topics';
  return { ...page, forum: { ...page.forum,
    [key]: rowsOf(page).filter(row => (!confirmed || confirmed.has(row.id)) && !(earlier && earlier.has(row.id))) } };
}

// A retry reads the scope again but keeps the current result, each record once, until its traversal completes.
function retryPatch(record) {
  const prior = record.state === 'completed' ? { runId: record.runId, count: record.ids.length, pages: record.pages.length } : record.prior;
  const baselinePages = prior && record.pages.slice(0, prior.pages).filter((_, i) => rowsOf(projected(record, i)).length).length;
  const pages = record.pages.map((_, index) => projected(record, index)).filter(page => rowsOf(page).length);
  const ids = pages.flatMap(page => rowsOf(page).map(row => row.id));
  return { prior: prior && { ...prior, pages: baselinePages }, runId: randomUUID(), state: 'queued', dismissed: false, attempts: 0, cursor: null, seen: [], visited: [],
    reason: undefined, ...(pages.length ?
      { pages, ids, confirmedIds: ids, reconciling: true, base: pages.length, coverage: 'partial' } :
      { pages: [], ids: [], confirmedIds: undefined, reconciling: false, base: undefined, channelId: undefined,
        coverage: 'not_queried' }) };
}

function summary(record) {
  const { id, runId, origin, topicId, state, coverage, ids, pages, version, createdAt, updatedAt, waitUntil, reason } = record;
  const actions = [];
  if (activeStates.has(state) && state !== 'cancelling') actions.push('pause', 'cancel');
  if (recoverableStates.has(state)) {
    if (!['storage_limit', 'page_limit'].includes(reason)) actions.push('resume');
    actions.push('cancel');
  }
  if (['completed', 'failed', 'cancelled', 'partial'].includes(state)) actions.push('retry', 'dismiss');
  return { id, runId, module: 'telegram', kind: 'inventory', origin, topicId, state, coverage,
    ...(record.prior && { prior: record.prior }),
    processed: (record.confirmedIds ?? ids).length, pages: pages.length, version, createdAt, updatedAt, waitUntil, reason, actions };
}

export function inventoryOperations(config, readPage, { now = Date.now, minDelay = 200 } = {}) {
  const dir = join(dirname(config.file), 'inventory-operations-v1');
  const files = id => sessionStore(join(dir, id + '.enc'), config.encryptionKey,
    ['inventory-v1', config.actor, config.ownerId, id], maxRecordBytes);
  // flock(1) locks the inherited open file description. The parent retains that
  // descriptor until its serialized work drains, including rename and fsync.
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
  const records = new Map();
  const sizes = new Map();
  // Records that cannot be read (damaged envelope, another key, unknown format). Their IDs stay reserved and
  // their files untouched; the other operations keep working.
  const unreadable = new Map();
  let serial = Promise.resolve();
  let loaded = false;
  let closed = false;
  let timer;
  let timerDue;
  let execution;
  let muteUntil = 0;
  let mutationTimes = [];

  const channelFor = origin => (origin === 'backup' ? config.backupForum : config.forum)?.channelId;
  const allowed = row => row && channelFor(row.origin) === row.scopeId;

  function serially(task) {
    const result = serial.then(task);
    serial = result.catch(() => {});
    return result;
  }

  async function save(record, patch) {
    const next = { ...record, ...patch, version: record.version + 1, updatedAt: now() };
    const text = JSON.stringify(next);
    const bytes = Buffer.byteLength(text);
    const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    // Leave room to transition a full record to Partial and to record a cancellation.
    if (bytes > maxRecordBytes || (patch.pages && bytes > maxRecordBytes - 4096) ||
        total - (sizes.get(next.id) ?? 0) + bytes > maxStoreBytes + (patch.pages ? -4096 : 0)) {
      return false;
    }
    if (closed || directoryFd === undefined) throw new Error('Inventory writer stopped.');
    try {
      await files(next.id).write(text);
    } catch (cause) {
      // A directory-sync failure can follow a successful rename. Only a fresh
      // load can establish which checkpoint is present. Keep the lock until exit.
      closed = true;
      clearTimeout(timer);
      execution?.controller.abort(new Error('Inventory checkpoint uncertain.'));
      console.warn('[rhea-telegram] inventory checkpoint uncertain; restart required', { id: next.id });
      throw cause;
    }
    records.set(next.id, next);
    sizes.set(next.id, bytes);
    return true;
  }

  async function load() {
    if (closed) throw new Error('Inventory writer stopped.');
    if (loaded) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    claimDirectory();
    for (const filename of await readdir(dir)) {
      // A write interrupted before its rename leaves a private temporary file; the record kept its previous state.
      if (/^\.(?:[a-f0-9-]{36}|writer)\.enc\.[a-f0-9]{16}$/.test(filename)) {
        await rm(join(dir, filename), { force: true });
        continue;
      }
      const id = filename.endsWith('.enc') && filename.slice(0, -4);
      if (!operationId(id)) continue;
      let text;
      let record;
      try {
        text = await files(id).read();
        record = JSON.parse(text);
        if (record?.id !== id || record.schema !== 1) throw Object.assign(new Error('schema'), { rheaReason: 'schema' });
      } catch (failure) {
        const reason = failure.rheaReason ?? (failure instanceof SyntaxError ? 'format' :
          failure.message === 'Invalid session envelope.' ? 'envelope' :
            /authenticate/.test(failure.message ?? '') ? 'authentication' : 'io');
        unreadable.set(id, reason);
        sizes.set(id, (await stat(join(dir, filename))).size);
        // The operation UUID and a reason only: no content, owner or key material.
        console.warn('[rhea-telegram] inventory record unreadable', { id, reason });
        continue;
      }
      records.set(id, record);
      sizes.set(id, Buffer.byteLength(text));
      if (elapsedStates.has(record.state)) {
        const state = record.state === 'cancelling' ? 'cancelled' : 'interrupted';
        if (!await save(record, { state, reason: 'reader_restarted' })) throw new Error('Inventory storage limit.');
      }
    }
    loaded = true;
  }

  function schedule() {
    if (closed || !loaded || execution) return;
    const pending = [...records.values()].filter(row =>
      allowed(row) && ['queued', 'waiting_telegram', 'waiting_connector'].includes(row.state));
    const orphaned = [...records.values()].some(row => elapsedStates.has(row.state));
    if (!pending.length && !orphaned) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const next = orphaned ? now() : Math.min(...pending.map(row => row.waitUntil ?? now()));
    const delay = Math.max(minDelay, muteUntil - now(), next - now());
    const due = now() + delay;
    if (timer && timerDue <= due) return;
    clearTimeout(timer);
    timerDue = due;
    timer = setTimeout(() => {
      timer = undefined;
      void advance().catch(() => {
        // A failed checkpoint leaves the last successful snapshot on disk.
        console.warn('[rhea-telegram] inventory checkpoint unavailable');
        muteUntil = now() + 5000;
        schedule();
      });
    }, delay);
    timer.unref?.();
  }

  async function apply(record, result) {
    if (transient.has(result.state)) {
      const attempts = record.attempts + 1;
      if (result.state === 'rate_limited' && result.retryAt > now()) {
        return save(record, { state: 'waiting_telegram', waitUntil: result.retryAt, reason: 'rate_limited' });
      }
      if (attempts <= 8) return save(record, { attempts, state: 'waiting_connector',
        waitUntil: now() + Math.min(30_000, 1000 * 2 ** (attempts - 1)),
        reason: result.state === 'busy' ? 'busy' : 'connector_unavailable' });
    }
    if (reconciliation.has(result.state) && record.cursor && !record.reconciling) {
      // Keep confirmed pages available while rebuilding the cursor. Only a completed traversal supersedes them;
      // `base` marks where the replacement traversal's pages start.
      return save(record, { state: 'queued', cursor: null, reconciling: true, base: record.pages.length, seen: [], visited: [] });
    }
    const expected = record.topicId === undefined ? 'forum_topics' : 'forum_page';
    const forum = result.state === expected && forumResponse(expected, result.forum);
    if (forum && forum.channelId === record.scopeId &&
        (record.topicId === undefined ? forum.scope === (record.origin === 'backup' ? 'backup' : undefined) :
          forum.topicId === record.topicId) && (!forum.next || (!record.seen.includes(forum.next) && forum.next !== record.cursor))) {
      const rows = forum.topics ?? forum.posts;
      const known = new Set(record.reconciling ? record.visited : record.ids);
      const newRows = rows.filter(row => !known.has(row.id));
      const page = { state: expected, forum: { ...forum, next: null,
        [forum.topics ? 'topics' : 'posts']: newRows } };
      const visited = [...new Set([...record.visited, ...rows.map(row => row.id)])];
      let pages = [...record.pages, page];
      // A finished replacement traversal supersedes the pages read before the cursor failed: each record once,
      // with its current data. An unfinished one keeps them as the best evidence.
      const replaced = !forum.next && record.reconciling;
      if (replaced) pages = pages.slice(record.base ?? 0);
      const ids = replaced ? visited : [...new Set([...record.ids, ...rows.map(row => row.id)])];
      if (pages.length >= maxPages && forum.next) return save(record, { state: 'partial', reason: 'page_limit' });
      if (await save(record, {
        channelId: forum.channelId, pages, ids, visited, cursor: forum.next, reconciling: replaced ? false : record.reconciling,
        base: replaced ? undefined : record.base, seen: forum.next ? [...record.seen, forum.next] : [], attempts: 0,
        state: forum.next ? 'queued' : 'completed', coverage: forum.next ? 'partial' : visited.length ? 'verified' : 'empty',
        prior: forum.next ? record.prior : undefined, confirmedIds: forum.next ? undefined : visited, reason: undefined,
      })) return true;
      return save(record, { state: 'partial', coverage: record.pages.length ? 'partial' : 'unavailable', reason: 'storage_limit' });
    }
    const hasPages = record.pages.length > 0;
    const reason = blocked.has(result.state) || reconciliation.has(result.state) || result.state === 'forum_unavailable' ?
      result.state : forum ? 'forum_changed' : 'connector_unavailable';
    return save(record, { state: (hasPages || transient.has(result.state)) ? 'partial' : 'failed',
      coverage: blocked.has(result.state) ? 'blocked' : hasPages ? 'partial' : 'unavailable', reason });
  }

  async function recoverOrphans() {
    for (const record of records.values()) {
      if (!elapsedStates.has(record.state)) continue;
      const state = record.state === 'cancelling' ? 'cancelled' : 'interrupted';
      if (!await save(record, { state, reason: 'connector_unavailable' })) throw new Error('Inventory storage limit.');
    }
  }

  async function advance() {
    const job = await serially(async () => {
      if (execution || closed) return;
      await recoverOrphans();
      // Give other scopes a turn between pages.
      const record = [...records.values()].filter(row => allowed(row) && ['queued', 'waiting_connector', 'waiting_telegram'].includes(row.state) &&
        !(row.waitUntil > now())).sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (!record) return;
      if (!await save(record, { state: 'running', waitUntil: undefined })) throw new Error('Inventory storage limit.');
      execution = { id: record.id, controller: new AbortController() };
      return { record, ...execution };
    });
    if (!job) return schedule();
    const { record, controller } = job;
    const { cursor, topicId, origin } = record;
    try {
      const result = await readPage(topicId === undefined ? 'forumtopics' : 'forumpage',
        { cursor, ...(topicId !== undefined && { topicId }), ...(origin === 'backup' && { scope: 'backup' }) },
        controller.signal).catch(() => ({ state: 'unavailable' }));
      await serially(async () => {
        try {
          if (closed) return;
          const current = records.get(record.id);
          const saved = current.state === 'cancelling' ? await save(current, { state: 'cancelled' }) :
            current.state === 'running' ? await apply(current, result) : true;
          if (!saved) throw new Error('Inventory storage limit.');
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
      const record = records.get(query.id);
      if (!allowed(record)) return error('not_found', 404);
      if (query.page === undefined) return operationReply({ operation: summary(record) });
      if (query.runId !== record.runId) return error('conflict', 409);
      if (!record.pages[Number(query.page)]) return error('not_found', 404);
      return operationReply({ operation: summary(record), page: projected(record, Number(query.page)) });
    }
    const visible = [...records.values()].filter(row => allowed(row) && !row.dismissed && (!query.state || row.state === query.state))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const offset = Number(query.offset ?? 0);
    const active = [...records.values()].filter(row => allowed(row) && activeStates.has(row.state)).length;
    return operationReply({ active, operations: visible.slice(offset, offset + 20).map(summary),
      next: offset + 20 < visible.length ? offset + 20 : null });
  }

  async function change(command) {
    let record;
    if (command.action === 'start') {
      if (unreadable.has(command.key)) return error('conflict', 409);
      record = [...records.values()].find(row => row.id === command.key);
      const scope = scopeFor(command);
      if (record && (!allowed(record) || scopeFor(record) !== scope)) return error('conflict', 409);
      record ??= [...records.values()].find(row => allowed(row) && scopeFor(row) === scope);
      if (record) {
        if (record.dismissed && !await save(record, { dismissed: false })) return error('capacity', 409);
        return operationReply({ operation: summary(records.get(record.id)) });
      }
      if (records.size + unreadable.size >= maxRecords) return error('capacity', 409);
      const scopeId = channelFor(command.origin);
      if (!scopeId) return error('not_allowed', 403);
      record = { schema: 1, id: command.key, runId: randomUUID(), origin: command.origin, scopeId, topicId: command.topicId,
        state: 'queued', coverage: 'not_queried', version: 0, createdAt: now(), cursor: null,
        pages: [], ids: [], visited: [], seen: [], attempts: 0 };
      if (!await save(record, {})) return error('capacity', 409);
    } else {
      record = records.get(command.id);
      if (!allowed(record)) return error('not_found', 404);
      if (command.runId !== record.runId || !summary(record).actions.includes(command.action)) {
        return error('conflict', 409);
      }
      const running = execution?.id === record.id;
      const patch = command.action === 'cancel' ? { state: running ? 'cancelling' : 'cancelled' } :
        command.action === 'pause' ? { state: 'paused' } : command.action === 'dismiss' ? { dismissed: true } :
          command.action === 'retry' ? retryPatch(record) :
            { state: 'queued', attempts: 0, dismissed: false, reason: undefined };
      // A manual pause/resume cannot bring forward a Telegram FloodWait.
      if (['resume', 'retry'].includes(command.action) && record.waitUntil > now()) {
        patch.state = record.reason === 'rate_limited' ? 'waiting_telegram' : 'waiting_connector';
      }
      if (!await save(record, patch)) return error('capacity', 409);
      if (running && ['pause', 'cancel'].includes(command.action)) execution.controller.abort(new Error('Inventory stopped.'));
    }
    schedule();
    return operationReply({ operation: summary(records.get(record.id)) });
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
