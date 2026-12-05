import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFile, link, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FloodWaitError, RPCError, SlowModeWaitError } from 'teleproto/errors';
import { forumId } from '../src/rhea/library/forum-contract.mjs';
import { mirrorLimit } from '../src/rhea/library/mirror-contract.mjs';
import { organizationInput, rebuildJournalLimit, rebuildPublicationLimit } from '../src/rhea/library/organization-contract.mjs';
import { MirrorPreflightError, mirrorUnits, postDifference } from './mirror-messages.mjs';
import { auditRebuild } from './rebuild-audit.mjs';

const approvalTtl = 5 * 60_000;
const rebuildBatchSize = 8;
// A plan read from Telegram is reused by the same connection for consecutive batches and for an approval that
// follows its preview; the source is read again before the last batch is validated and after this window.
const planReuseMs = 10 * 60_000;
const approvalReuseMs = 2 * 60_000;
const verificationReuseMs = 3 * 60_000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const hostingApproval = config => config.cloudMirror && config.cloud?.channelId && !config.cloud.readOnly ?
  digest([config.actor, config.ownerId, config.forum?.channelId, config.cloud.channelId]) : undefined;
const idsOf = unit => unit.map(post => post.id);
const fingerprint = posts => posts.map(({ id, parent, album, contents, detachedReplyTo }) =>
  [id, parent, album, contents, ...(detachedReplyTo === undefined ? [] : [detachedReplyTo])]);

export function telegramWaitSeconds(error) {
  const match = /^(?:FLOOD(?:_PREMIUM)?_WAIT|SLOWMODE_WAIT)_(\d+)$/.exec(error?.errorMessage ?? '');
  const seconds = Number(error instanceof FloodWaitError || error instanceof SlowModeWaitError ? error.seconds : match?.[1]);
  return Number.isInteger(seconds) && seconds > 0 && seconds <= 2_147_483_647 ? seconds : 0;
}

export function telegramFailureCode(error) {
  return error instanceof RPCError && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.errorMessage) ? error.errorMessage : undefined;
}

const rebuildJournalPath = file => join(dirname(file), 'letter-rebuild-pilot.jsonl');

async function saveRebuildBlock(journal, log, issue) {
  const file = await openJournalAppend(journal, log);
  try { await append(file, { type: 'blocked', step: log.step, issue }); }
  finally { await file.close(); }
}

export async function pauseRebuild(config, log, telegramCode) {
  if (!log?.selection || log.blocked || log.validated === log.units.length * (log.selection.backupTopicId === undefined ? 1 : 2)) return;
  const issue = { side: 'reader', code: 'retries_exhausted', ...(telegramCode && { telegramCode }) };
  await saveRebuildBlock(rebuildJournalPath(config.file), log, issue);
  return issue;
}

const cancellationArchive = (file, job) => join(dirname(file), 'letter-rebuild-cancelled-' + job + '.jsonl');

export async function rebuildJob(config, path = rebuildJournalPath(config.file)) {
  try {
    const entry = await stat(path, { bigint: true });
    return digest([config.actor, config.ownerId, String(entry.ino), String(entry.birthtimeNs)]);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function rebuildCancellationMarked(config, job) {
  return job !== undefined && await rebuildJob(config, cancellationArchive(config.file, job)) === job;
}

async function syncJournalDirectory(file) {
  const dir = await open(dirname(file), 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

export async function markRebuildCancellation(config, job) {
  const journal = rebuildJournalPath(config.file);
  if (await rebuildJob(config, journal) !== job) return false;
  try {
    // The second name for the same file is both a durable cancellation request and the archive.
    await link(journal, cancellationArchive(config.file, job));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!await rebuildCancellationMarked(config, job)) return false;
  await syncJournalDirectory(journal);
  return true;
}

const suspensionMarker = (config, job) => join(dirname(config.file), 'letter-rebuild-suspended-' + job + '.jsonl');

export async function rebuildSuspensionMarked(config, job) {
  return job !== undefined && await rebuildJob(config, suspensionMarker(config, job)) === job;
}

export async function markRebuildSuspension(config, job) {
  const journal = rebuildJournalPath(config.file);
  if (await rebuildJob(config, journal) !== job) return false;
  try {
    await link(journal, suspensionMarker(config, job));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!await rebuildSuspensionMarked(config, job)) return false;
  await syncJournalDirectory(journal);
  return true;
}

export async function clearRebuildSuspension(config, job) {
  if (!await rebuildSuspensionMarked(config, job)) return;
  const marker = suspensionMarker(config, job);
  await unlink(marker);
  await syncJournalDirectory(marker);
}

export async function archiveCancelledRebuild(config, job) {
  const journal = rebuildJournalPath(config.file);
  if (await rebuildJob(config, journal) !== job) return false;
  if (!await rebuildCancellationMarked(config, job)) throw new Error('Missing rebuild cancellation archive.');
  await clearRebuildSuspension(config, job);
  await unlink(journal);
  await syncJournalDirectory(journal);
  return true;
}


export function rebuildMirror(config, input, selection) {
  const { sourceTopicId, currentTopicId, replacementTopicId, backupTopicId, letter, ids, beforeId, insertions, order,
    coverIds, blockIds, excludeIds, publications, useCurrentTopic, repairOfTopicId } = input;
  return {
    source: { ...config.forum, topicId: currentTopicId },
    intake: { ...config.forum, topicId: sourceTopicId },
    ...(backupTopicId === undefined ? { destination: { ...config.forum, topicId: replacementTopicId } } : {
      local: { ...config.forum, topicId: replacementTopicId },
      destination: { ...config.backupForum, topicId: backupTopicId },
    }),
    ...(repairOfTopicId && { previous: { ...config.forum, topicId: repairOfTopicId } }),
    rebuild: { letter, ids, beforeId, insertions, order, coverIds, blockIds, excludeIds, publications, useCurrentTopic, repairOfTopicId, selection },
  };
}

const targetScope = destination => digest([destination.channelId, destination.topicId]);

function planScope(config, { source, destination, local, rebuild, intake, organization }) {
  const ordered = organization ?? rebuild;
  return digest([config.actor, config.ownerId, source.channelId, source.topicId, targetScope(destination), ...(local ? [local.topicId] : []),
    ...(ordered ? [ordered.letter, ordered.ids] : []), ...(rebuild ? [intake.topicId, rebuild.beforeId] : []),
    ...(rebuild?.insertions ? [rebuild.insertions] : []), ...(rebuild?.order ? [rebuild.order] : []),
    ...(rebuild?.coverIds ? [rebuild.coverIds] : []),
    ...(rebuild?.blockIds || rebuild?.excludeIds ? [{ blocks: rebuild.blockIds, excluded: rebuild.excludeIds }] : []),
    ...(rebuild?.publications ? [rebuild.publications] : []), ...(rebuild?.useCurrentTopic ? [true] : []),
    ...(rebuild?.repairOfTopicId ? [{ repairOfTopicId: rebuild.repairOfTopicId }] : [])]);
}

async function readJournalFile(path, { scope, dual, ordered, limit, maxBytes, recoverTail = false }) {
  let file;
  try {
    file = await open(path, 'r');
    const { size } = await file.stat();
    if (size < 1 || size > maxBytes) return false;
    const bytes = Buffer.alloc(size);
    if ((await file.read(bytes, 0, size, 0)).bytesRead !== size) return false;
    const end = bytes.lastIndexOf(10) + 1;
    if (!end || (!recoverTail && end !== size)) return false;
    const lines = bytes.toString('utf8', 0, end - 1).split('\n').map(line => JSON.parse(line));
    const header = lines[0];
    if (!/^[a-f0-9]{64}$/.test(header?.scope ?? '')) return false;
    if (end !== size && (!header.selection || header.batch !== true)) return false;
    const hasBackup = header.selection ? header.selection.backupTopicId !== undefined : dual;
    const parse = dual => readLog(lines, scope ?? header.scope, dual, ordered, limit);
    const log = hasBackup === undefined ? parse(false) ?? parse(true) : parse(hasBackup);
    return log ? { ...log, ...(end !== size && { validBytes: end }) } : false;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally {
    await file?.close();
  }
}

export async function rebuildRecord(config, path = rebuildJournalPath(config.file)) {
  const log = await readJournalFile(path,
    { ordered: true, limit: rebuildPublicationLimit, maxBytes: rebuildJournalLimit, recoverTail: true });
  if (!log) return log;
  if (log.selection === undefined) return { legacy: true };
  const selection = organizationInput('rebuildstatus', log.selection);
  if (!selection?.order || !log.batch || !config.forum || (selection.backupTopicId !== undefined && !config.backupForum) ||
      log.scope !== planScope(config, rebuildMirror(config, selection))) return false;
  return { ...log, selection };
}

export async function completedLetter(config, letter) {
  const complete = log => log?.selection?.letter === letter && log.selection.backupTopicId !== undefined &&
    !log.blocked && log.validated === log.units.length * 2;
  const current = await rebuildRecord(config);
  if (complete(current)) return current;
  if (current === false || (current && !current.selection) || current?.selection?.letter === letter) return null;
  const directory = dirname(config.file);
  let latest;
  for (const name of await readdir(directory)) {
    if (!/^letter-rebuild-[a-f0-9]{64}\.jsonl$/.test(name)) continue;
    const log = await rebuildRecord(config, join(directory, name));
    if (complete(log) && (!latest || log.at > latest.at)) latest = log;
  }
  return latest;
}

export async function rebuildForTopic(config, topicId) {
  const matches = log => log?.selection?.replacementTopicId === topicId;
  const current = await rebuildRecord(config);
  if (matches(current)) return { ...current, path: rebuildJournalPath(config.file) };
  const directory = dirname(config.file);
  let latest;
  for (const name of await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    if (!/^letter-rebuild-(?:cancelled-)?[a-f0-9]{64}(?:-(?:redone-\d+|restored-[a-f0-9]{24}))?\.jsonl$/.test(name)) continue;
    const path = join(directory, name);
    const log = await rebuildRecord(config, path);
    if (matches(log) && (!latest || log.at > latest.at)) latest = { ...log, path };
  }
  return latest;
}

export async function archivedRebuild(config, job) {
  const path = cancellationArchive(config.file, job);
  if (await rebuildJob(config, path) !== job) return null;
  const log = await rebuildRecord(config, path);
  return log?.selection && log.validated < log.units.length * (log.selection.backupTopicId === undefined ? 1 : 2) ?
    { job, path, log } : null;
}

export async function findArchivedRebuild(config, input) {
  const names = await readdir(dirname(config.file));
  let candidate;
  for (const name of names) {
    const job = /^letter-rebuild-cancelled-([a-f0-9]{64})\.jsonl$/.exec(name)?.[1];
    if (!job) continue;
    const saved = await archivedRebuild(config, job);
    if (!saved || !['letter', 'currentTopicId', 'replacementTopicId', 'backupTopicId', 'useCurrentTopic']
      .every(key => saved.log.selection[key] === input[key])) continue;
    if (!candidate || saved.log.at > candidate.log.at) candidate = saved;
  }
  return candidate;
}

export async function activateArchivedRebuild(config, path, completed) {
  const active = rebuildJournalPath(config.file);
  const temporary = active + '.restore-' + randomBytes(12).toString('hex');
  try {
    await copyFile(path, temporary, constants.COPYFILE_EXCL);
    const file = await open(temporary, 'r+');
    try { await file.sync(); } finally { await file.close(); }
    // A fresh inode gives the restored job its own ID and leaves the cancellation archive intact.
    if (completed) {
      await link(active, join(dirname(active), 'letter-rebuild-' + completed.scope + '-restored-' + randomBytes(12).toString('hex') + '.jsonl'));
      await syncJournalDirectory(active);
      await rename(temporary, active);
    } else {
      await link(temporary, active);
    }
    await syncJournalDirectory(active);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

const awaitingReceipt = log => log.intent && !log.receipt && !log.intentDeferred;

function verifiedCopies(log, dual) {
  if (!log.batch) return { copies: log.copies, ...(dual && { localCopies: log.localCopies }) };
  const postsThrough = end => log.units.slice(0, end).reduce((count, unit) => count + unit.length, 0);
  const localUnits = dual ? log.units.length : 0;
  return { copies: log.copies.slice(0, postsThrough(Math.max(0, log.validated - localUnits))),
    ...(dual && { localCopies: log.localCopies.slice(0, postsThrough(Math.min(localUnits, log.validated))) }) };
}

export function rebuildActivity(log, running, now, retryAt, reconciling) {
  if (log === false) return { phase: 'unreadable' };
  if (!log) return { phase: 'idle' };
  if (log.legacy) return { phase: 'legacy' };
  const deadline = Math.max(retryAt, log.retryAt);
  const checkingReceipt = awaitingReceipt(log);
  const dual = log.selection.backupTopicId !== undefined;
  const { copies, localCopies } = verifiedCopies(log, dual);
  const done = copies.length === log.total;
  const phase = done ? 'done' : log.blocked || !running ? 'stopped' :
    deadline > now ? 'waiting' : (checkingReceipt && reconciling) || log.step > log.validated ? 'verifying' : 'running';
  const side = dual && log.step < log.units.length ? 'local' : 'destination';
  const issue = log.blocked?.issue ?? (checkingReceipt && phase === 'stopped' ? { side, code: 'receipt_unconfirmed' } : undefined);
  return { phase, letter: log.selection.letter, ...(log.selection.useCurrentTopic && { useCurrentTopic: true }), total: log.total, local: (localCopies ?? copies).length,
    ...(phase === 'stopped' && { canResume: true }),
    ...(dual && { backup: copies.length }), ...(phase === 'waiting' && { retryAt: deadline }),
    ...(issue && { issue }) };
}

function readLog(lines, scope, dual, ordered, limit) {
  const [header, ...events] = lines;
  if (header?.type !== 'approved' || header.scope !== scope ||
      !/^[0-9a-f]{64}$/.test(header.evidence ?? '') || !Array.isArray(header.units) ||
      header.units.some(unit => !Array.isArray(unit) || !unit.length || unit.length > 10)) return null;
  const ids = header.units.flat();
  if (!ids.length || ids.length > limit || new Set(ids).size !== ids.length ||
      ids.some((id, i) => !forumId(id) || (!ordered && i && ids[i - 1] >= id))) return null;
  const copies = [];
  const localCopies = [];
  let step = 0;
  let intent;
  let receipt;
  let retryAt = 0;
  let intentDeferred = false;
  let validated = 0;
  let blocked;
  let promoted = false;
  for (const event of events) {
    if (!promoted && !blocked && header.selection?.repairOfTopicId && !dual && event?.type === 'promoted' &&
        event.step === step && step === validated && step === header.units.length) {
      promoted = true;
      continue;
    }
    if (header.selection && event?.type === 'blocked' && event.step === step) {
      blocked = { state: 'mirror_changed', issue: event.issue };
      continue;
    }
    if (blocked) {
      if (event?.type !== 'resumed' || event.step !== step) return null;
      blocked = undefined;
      continue;
    }
    if (event?.type === 'cooldown' && event.step === step && Number.isSafeInteger(event.until) && event.until > retryAt) {
      retryAt = event.until;
      continue;
    }
    if (header.batch === true && event?.type === 'validated' && event.step === step &&
        step > validated) {
      validated = step;
      continue;
    }
    const local = dual && step < header.units.length;
    const unit = header.units[dual && !local ? step - header.units.length : step];
    if (!unit || event?.step !== step) return null;
    const targetCopies = local ? localCopies : copies;
    const last = targetCopies.at(-1)?.destinationId ?? 0;
    if (event.type === 'intent' && (!intent || intentDeferred) && Array.isArray(event.ids) && event.ids.length === unit.length &&
        (!intent || event.ids.every((id, i) => id === intent.ids[i])) &&
        new Set(event.ids).size === unit.length && event.ids.every(id => typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id))) {
      intent = event;
      intentDeferred = false;
      retryAt = 0;
    } else if (event.type === 'deferred' && awaitingReceipt({ intent, receipt, intentDeferred }) &&
        Number.isSafeInteger(event.until) && event.until > retryAt) {
      intentDeferred = true;
      retryAt = event.until;
    } else if (event.type === 'receipt' && awaitingReceipt({ intent, receipt, intentDeferred }) && Array.isArray(event.ids) && event.ids.length === unit.length &&
        event.ids.every((id, i) => forumId(id) && id > (i ? event.ids[i - 1] : last))) {
      receipt = event;
    } else if ((event.type === 'verified' || (header.batch === true && event.type === 'sent')) && receipt) {
      targetCopies.push(...receipt.ids.map((id, i) => ({ sourceId: unit[i], destinationId: id })));
      step++;
      if (event.type === 'verified') validated = step;
      intent = receipt = undefined;
      intentDeferred = false;
      retryAt = 0;
    } else {
      return null;
    }
  }
  return { ...header, total: ids.length, step, copies, localCopies, intent, receipt, intentDeferred, retryAt, validated, blocked, promoted };
}

async function append(handle, event) {
  await handle.writeFile(JSON.stringify(event) + '\n');
  await handle.sync();
}

async function openJournalAppend(journal, log) {
  const file = await open(journal, 'a');
  try {
    // Each send requires a synced intent. An incomplete last line was interrupted before it was committed.
    if (log.validBytes !== undefined) {
      await file.truncate(log.validBytes);
      await file.sync();
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function destinationDifference(source, destination, mappings) {
  if (!destination) return { detail: 'unreadable_history' };
  if (destination.length !== mappings.length || destination.some((post, i) => post.id !== mappings[i].destinationId)) {
    const recorded = new Set(mappings.map(copy => copy.destinationId));
    const present = new Set(destination.map(post => post.id));
    const unexpected = destination.filter(post => !recorded.has(post.id));
    const missing = mappings.filter(copy => !present.has(copy.destinationId));
    const postId = unexpected[0]?.id ?? missing[0]?.destinationId;
    return { detail: 'different_ids', ...(postId && { postId }),
      ...(unexpected.length && { unexpectedCount: unexpected.length }), ...(missing.length && { missingCount: missing.length }) };
  }
  const parents = new Map(mappings.map(copy => [copy.sourceId, copy.destinationId]));
  const groups = new Map();
  const usedAlbums = new Set();
  for (let i = 0; i < mappings.length; i++) {
    const original = source[i];
    const copy = destination[i];
    if (!original || original.id !== mappings[i].sourceId) return { detail: 'different_post', postId: copy.id };
    const difference = postDifference(original, copy, original.parent === null ? null : parents.get(original.parent));
    if (difference) return { detail: 'different_post', postId: copy.id, ...difference };
    if (original.album !== null) {
      if (!groups.has(original.album)) {
        if (usedAlbums.has(copy.album)) return { detail: 'different_layout', postId: copy.id, fields: ['album'] };
        groups.set(original.album, copy.album);
        usedAlbums.add(copy.album);
      }
      if (groups.get(original.album) !== copy.album) return { detail: 'different_layout', postId: copy.id, fields: ['album'] };
    }
  }
  if (!mirrorUnits(destination)) return { detail: 'different_layout' };
}

function verifyDestination(source, destination, mappings) {
  return !destinationDifference(source, destination, mappings);
}

function checkDestination(source, destination, mappings, side) {
  const difference = destinationDifference(source, destination, mappings);
  if (difference) {
    const error = new MirrorPreflightError(side, 'destination_changed');
    Object.assign(error.issue, difference);
    throw error;
  }
}

function receivedAfterIntent(posts, history, mappings, unit) {
  const suffix = history?.slice(mappings.length);
  if (suffix?.length !== unit.length || !suffix.every(post => post.message?.out === true) ||
      !verifyDestination(posts, history, [...mappings, ...suffix.map((post, index) =>
        ({ sourceId: unit[index].id, destinationId: post.id }))])) return undefined;
  return suffix.map(post => post.id);
}

export function mirrorControl(config, now = Date.now, recoveryPath) {
  if (!config.mirror) return { handle: async () => ({ state: 'mirror_disabled' }), reset() {} };
  const { source, destination, local } = config.mirror;
  const { rebuild, intake, organization } = config.mirror;
  const ordered = organization ?? rebuild;
  const limit = rebuild ? rebuildPublicationLimit : mirrorLimit;
  const scope = planScope(config, config.mirror);
  const journal = rebuild ? recoveryPath ?? rebuildJournalPath(config.file) :
    join(dirname(config.file), ordered ? 'organization-pilot.jsonl' : 'mirror-' + targetScope(destination) + '.jsonl');
  const archive = scope => join(dirname(journal), 'letter-rebuild-' + scope + '.jsonl');
  const reservation = !ordered && local && join(dirname(journal), 'mirror-local-' + targetScope(local) + '.lock');
  let pending;
  let active = false;
  // In-process memory only; a restart reads everything again from Telegram and the journal.
  let cached;
  let verified;
  let verification;
  const reusablePlan = (client, window) => cached && cached.client === client && now() - cached.at < window ? cached.plan : undefined;

  const readStored = (path, scope) => readJournalFile(path,
    { scope, dual: Boolean(local), ordered: Boolean(ordered), limit, maxBytes: rebuild ? rebuildJournalLimit : 16384, recoverTail: Boolean(rebuild) });

  async function readJournal() {
    const current = await readStored(journal, rebuild ? undefined : scope);
    if (!rebuild || current === false || current?.scope === scope) return current;
    const saved = await readStored(archive(scope), scope);
    if (saved !== null) return saved;
    if (current && status(current).state !== 'mirror_done') return 'other_plan';
    return null;
  }

  function status(log) {
    if (log === null) return { state: 'mirror_idle' };
    if (log === 'other_plan') return { state: 'mirror_recovery', issue: { side: 'journal', code: 'rebuild_pending' } };
    if (!log) return rebuild ? { state: 'mirror_recovery', issue: { side: 'journal', code: 'checkpoint_invalid' } } :
      { state: 'mirror_recovery' };
    if (log.blocked) return log.blocked;
    if (rebuild && awaitingReceipt(log)) return unconfirmed(log);
    const state = log.copies.length === log.total && (!log.batch || log.step === log.validated) ? 'mirror_done' :
      awaitingReceipt(log) ? 'mirror_recovery' : 'mirror_progress';
    return progress(state, log);
  }

  function unconfirmed(log, retryConfirmation = false) {
    const onLocal = local && log.step < log.units.length;
    const unit = log.units[local && !onLocal ? log.step - log.units.length : log.step];
    return { ...progress('mirror_recovery', log), ...(retryConfirmation && { confirmationStep: log.step }),
      issue: { side: onLocal ? 'local' : 'destination', code: 'receipt_unconfirmed', postId: unit?.[0] } };
  }

  function progress(state, log) {
    return { state, mirror: { total: log.total, ...verifiedCopies(log, Boolean(local)) } };
  }

  async function inspect(client, cleanup = false) {
    const transport = ordered ? await client.organize(cleanup ? { ...config.mirror, cleanup } : config.mirror) : await client.mirror();
    if (!transport) throw new MirrorPreflightError('account', 'account_unverified');
    const posts = await transport.readSource();
    if (!posts) throw new MirrorPreflightError('source', 'history_unverified');
    if (!posts.length) throw new MirrorPreflightError('source', 'source_empty');
    const units = mirrorUnits(posts, (detail, id, relatedPostId) => {
      const sourceTopicId = rebuild?.ids.includes(id) ? intake.topicId : source.topicId;
      throw new MirrorPreflightError('source', 'album_or_reply', id, detail, { relatedPostId, sourceTopicId });
    });
    if (Boolean(transport.local) !== Boolean(local)) throw new MirrorPreflightError('local', 'history_unverified');
    const revision = transport.sourceRevision;
    const evidence = digest([scope, transport.sourceTitle, transport.destinationTitle,
      ...(local ? [transport.local.title] : []), fingerprint(posts), ...(ordered ? [revision] : [])]);
    return { transport, posts, units, evidence, revision };
  }

  // Which destinations still hold posts. An unreadable destination stops the preview.
  async function occupiedDestinations(plan, all = false) {
    const occupied = async read => {
      try {
        const posts = await read({ requireEmpty: true });
        return posts ? posts.length > 0 : undefined;
      } catch (error) {
        if (error instanceof MirrorPreflightError && error.issue?.code === 'destination_not_empty') return true;
        throw error;
      }
    };
    const target = await occupied(plan.transport.readDestination);
    if (target === undefined) throw new MirrorPreflightError('destination', 'history_unverified');
    if (target && !all) return ['destination'];
    const organized = local ? await occupied(plan.transport.local.read) : false;
    if (organized === undefined) throw new MirrorPreflightError('local', 'history_unverified');
    return [...(target ? ['destination'] : []), ...(organized ? ['local'] : [])];
  }

  const occupiedResult = (operation, occupied) => ({ state: operation === 'mirrorpreview' ? 'mirror_ineligible' : 'mirror_changed',
    issue: { side: occupied[0], code: 'destination_not_empty' }, occupied });

  // Keeps the finished record under a dated name: the audit trail stays, and this plan is free to run again.
  async function setFinishedAside() {
    const current = await readStored(journal);
    const from = current && current.scope === scope ? journal : archive(scope);
    const to = join(dirname(journal), 'letter-rebuild-' + scope + '-redone-' + now() + '.jsonl');
    await rename(from, to);
    await syncJournalDirectory(journal);
  }

  async function checkReservation() {
    if (!reservation) return;
    const owner = await readFile(reservation, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (owner !== null && owner !== scope) throw new MirrorPreflightError('local', 'destination_in_use');
  }

  async function reserveLocal() {
    if (!reservation) return;
    const file = await open(reservation, 'wx', 0o600).catch(error => {
      if (error.code === 'EEXIST') return null;
      throw error;
    });
    if (!file) return checkReservation();
    try {
      await file.writeFile(scope);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncJournalDirectory(reservation);
  }

  async function approve(preview, plan) {
    await reserveLocal();
    let file;
    const temporary = rebuild ? journal + '.pending' : undefined;
    try {
      if (rebuild) {
        const previous = await readStored(journal);
        if (previous !== null) {
          if (!previous) return status(previous);
          if (previous.scope === scope || status(previous).state !== 'mirror_done') return status('other_plan');
          await rename(journal, archive(previous.scope));
        }
      }
      file = await open(temporary ?? journal, temporary ? 'w' : 'wx', 0o600);
      const hosting = rebuild?.selection?.backupTopicId !== undefined && !rebuild.repairOfTopicId && hostingApproval(config);
      await append(file, { type: 'approved', scope, evidence: plan.evidence, units: plan.units.map(idsOf), at: now(),
        ...(hosting && { hosting }),
        approval: digest(preview.approval), ...(rebuild?.order && { batch: true }), ...(rebuild?.selection && { selection: rebuild.selection }) });
      if (temporary) await rename(temporary, journal);
      await syncJournalDirectory(journal);
      return progress('mirror_progress', { total: plan.posts.length, copies: [], localCopies: [] });
    } catch {
      return rebuild ? { state: 'mirror_recovery', issue: { side: 'journal', code: 'checkpoint_write_failed' } } :
        { state: 'mirror_recovery' };
    } finally {
      await file?.close();
    }
  }

  async function send(file, step, unit, mappings, copy, intent, replay, onLocal) {
    const parent = unit[0].parent === null ? null : mappings.find(item => item.sourceId === unit[0].parent)?.destinationId;
    if (parent === undefined) return { state: 'mirror_changed' };
    const ids = intent ? intent.ids.map(id => BigInt(id)) : unit.map(() => (randomBytes(8).readBigUInt64BE() >> 1n) || 1n);
    if (replay) await file.sync();
    else await append(file, { type: 'intent', step, ids: ids.map(String) });
    let receipt;
    try {
      receipt = await copy(unit, ids, parent);
    } catch (error) {
      const wait = telegramWaitSeconds(error);
      // A rejection on replay doesn't settle the outcome of the original send.
      if (wait && !replay) await append(file, { type: 'deferred', step, until: now() + wait * 1000 });
      if (replay && error?.errorMessage === 'RANDOM_ID_DUPLICATE') return { state: 'mirror_recovery' };
      const telegramCode = telegramFailureCode(error);
      // Refresh an expired reference through a fresh source read. The journal keeps the same random IDs.
      if (!wait && rebuild?.selection && [400, 403].includes(error?.code) && telegramCode &&
          !/^FILE_REFERENCE_(?:\d+_)?(?:EXPIRED|EMPTY|INVALID)$/.test(telegramCode) && telegramCode !== 'RANDOM_ID_DUPLICATE') {
        const post = unit[0];
        return { state: 'mirror_changed', issue: { side: onLocal ? 'local' : 'destination',
          code: 'telegram_rejected', postId: post.coverBefore ?? post.id, telegramCode,
          ...(post.coverBefore && { detail: 'inserted_cover' }) } };
      }
      throw error;
    }
    const last = mappings.at(-1)?.destinationId ?? 0;
    if (!Array.isArray(receipt) || receipt.length !== unit.length ||
        receipt.some((id, i) => !forumId(id) || id <= (i ? receipt[i - 1] : last))) return { state: 'mirror_recovery' };
    await append(file, { type: 'receipt', step, ids: receipt });
    return { receipt };
  }

  async function sourceMatches({ transport, posts, revision }) {
    const latest = await transport.readSource();
    return latest && digest(fingerprint(latest)) === digest(fingerprint(posts)) &&
      digest(transport.sourceRevision) === digest(revision);
  }

  function matchesApproval(log, plan) {
    return plan.evidence === log.evidence && digest(plan.units.map(idsOf)) === digest(log.units);
  }

  // Re-open a stopped run only after matching the saved plan and checking both destinations. Any
  // unconfirmed send stays in the journal for normal reconciliation with the original random IDs.
  async function verifyResume(log, client, plan = undefined) {
    plan ??= await inspect(client);
    if (!matchesApproval(log, plan)) return { state: 'mirror_changed', issue: { side: 'source', code: 'selection_changed' } };
    const { transport, posts, units } = plan;
    const onLocal = local && log.step < units.length;
    const unit = units[local && !onLocal ? log.step - units.length : log.step];
    const destinations = local ?
      [['local', transport.local.read, log.localCopies], ['destination', transport.readDestination, log.copies]] :
      [['destination', transport.readDestination, log.copies]];
    for (const [side, read, copies] of destinations) {
      const history = await read();
      const hasPending = unit && side === (onLocal ? 'local' : 'destination');
      const mappings = hasPending && log.receipt ?
        [...copies, ...log.receipt.ids.map((id, i) => ({ sourceId: unit[i].id, destinationId: id }))] : copies;
      const difference = destinationDifference(posts, history, mappings);
      if (difference &&
          !(hasPending && awaitingReceipt(log) && receivedAfterIntent(posts, history, mappings, unit))) {
        return { state: 'mirror_changed', issue: { side, code: 'destination_changed', ...difference } };
      }
    }
    if (log.blocked) {
      const file = await openJournalAppend(journal, log);
      try { await append(file, { type: 'resumed', step: log.step }); }
      finally { await file.close(); }
    }
    return progress('mirror_progress', log);
  }

  async function nextBatch(log, plan, batchSize = rebuildBatchSize, shouldStop) {
    const { posts, units, transport } = plan;
    const lastStep = units.length * (local ? 2 : 1);
    // Keep successful checks for this exact journal step across a Telegram cooldown. A new connection,
    // a changed plan, a new send or an expired snapshot forces a fresh verification.
    async function checks({ both, skip, final = false }) {
      if (verification?.plan !== plan || verification.step !== log.step ||
          now() - verification.at >= verificationReuseMs) {
        verification = { plan, step: log.step, at: now(), passed: new Set() };
      }
      const { passed } = verification;
      const writingLocal = local && log.step <= units.length && log.step < lastStep;
      const check = async (side, verify) => {
        if (side === skip || passed.has(side)) return;
        try {
          await verify();
          passed.add(side);
        } catch (error) {
          if (telegramWaitSeconds(error)) error.rheaVerification = side;
          throw error;
        }
      };
      if (!local || both || !writingLocal) {
        await check('destination', async () => checkDestination(posts, await transport.readDestination(), log.copies, 'destination'));
      }
      if (local && (both || writingLocal)) {
        await check('local', async () => checkDestination(posts, await transport.local.read(), log.localCopies, 'local'));
      }
      if (final) {
        await check('source', async () => {
          if (!await sourceMatches(plan)) throw new MirrorPreflightError('source', 'selection_changed');
        });
      }
    }
    const file = await openJournalAppend(journal, log);
    try {
      let replay;
      if (awaitingReceipt(log)) {
        const onLocal = local && log.step < units.length;
        const unit = units[onLocal || !local ? log.step : log.step - units.length];
        const mappings = onLocal ? log.localCopies : log.copies;
        const history = await (onLocal ? transport.local.read() : transport.readDestination());
        const suffix = history?.slice(mappings.length);
        if (suffix?.length) {
          const ids = receivedAfterIntent(posts, history, mappings, unit);
          if (!ids) return status(log);
          await append(file, { type: 'receipt', step: log.step, ids });
          log.receipt = { ids };
        } else if (!verifyDestination(posts, history, mappings)) {
          return status(log);
        }
        if (!log.receipt) replay = onLocal ? 'local' : 'destination';
        // With the original prefix intact, Telegram deduplicates replay using the saved random IDs.
      }
      // A crash can leave a durable receipt between its send and its inclusion in the batch.
      if (log.receipt) {
        const onLocal = local && log.step < units.length;
        const unit = units[onLocal || !local ? log.step : log.step - units.length];
        const mappings = onLocal ? log.localCopies : log.copies;
        mappings.push(...log.receipt.ids.map((id, index) => ({ sourceId: unit[index].id, destinationId: id })));
        await append(file, { type: 'sent', step: log.step++ });
        log.intent = log.receipt = undefined;
      }
      const known = verified?.plan === plan && verified.step === log.step;
      if (!known) await checks({ both: true, skip: replay, final: log.step === lastStep });
      if (log.step > log.validated) {
        await append(file, { type: 'validated', step: log.step });
        log.validated = log.step;
      }
      if (log.step === lastStep) return status(log);

      const onLocal = local && log.step < units.length;
      const target = onLocal ? transport.local : transport;
      const mappings = onLocal ? log.localCopies : log.copies;
      const end = Math.min(log.step + batchSize, onLocal ? units.length : lastStep);
      for (; log.step < end && !shouldStop(); log.step++) {
        const unit = units[local && !onLocal ? log.step - units.length : log.step];
        const sent = await send(file, log.step, unit, mappings, target.copy, log.intent, Boolean(replay && log.intent), onLocal);
        if (!sent.receipt) return sent.state === 'mirror_recovery' ? unconfirmed(log, true) : sent;
        await append(file, { type: 'sent', step: log.step });
        mappings.push(...sent.receipt.map((id, index) => ({ sourceId: unit[index].id, destinationId: id })));
        log.intent = undefined;
      }
      if (log.step === log.validated) return status(log);
      const boundary = log.step === lastStep || (local && log.step === units.length);
      await checks({ both: boundary, final: log.step === lastStep });
      verified = { plan, step: log.step };
      await append(file, { type: 'validated', step: log.step });
      log.validated = log.step;
      return status(log);
    } finally {
      await file.close();
    }
  }

  async function next(log, plan, shouldStop) {
    const { transport, posts, units } = plan;
    const step = log.step;
    const onLocal = local && step < units.length;
    const unit = units[local && !onLocal ? step - units.length : step];
    const read = onLocal ? transport.local.read : transport.readDestination;
    const copy = onLocal ? transport.local.copy : transport.copy;
    const verified = onLocal ? log.localCopies : log.copies;
    const received = log.receipt?.ids.map((id, i) => ({ sourceId: unit[i].id, destinationId: id }));
    const mappings = received ? [...verified, ...received] : verified;
    const otherMatches = async () => {
      if (!local) return true;
      const other = onLocal ? await transport.readDestination() : await transport.local.read();
      return verifyDestination(posts, other, onLocal ? log.copies : log.localCopies);
    };
    const current = await read();
    if (!verifyDestination(posts, current, mappings) || !await otherMatches()) return { state: 'mirror_changed' };

    const file = await open(journal, 'a');
    try {
      if (received) {
        if (!local && !ordered && !await transport.verifyMedia(current.slice(verified.length))) return { state: 'mirror_changed' };
        // Ordered runs verify metadata without downloading. Intermediate receipts already have fresh
        // source and destination snapshots. Keep a second pass at completion and after media probes.
        if (!ordered || step + 1 === units.length * (local ? 2 : 1)) {
          if (!verifyDestination(posts, await read(), mappings) || !await otherMatches()) return { state: 'mirror_changed' };
          const latest = await transport.readSource();
          if (!latest || digest(fingerprint(latest)) !== digest(fingerprint(posts)) ||
              (ordered && digest(transport.sourceRevision) !== digest(plan.revision))) return { state: 'mirror_changed' };
        }
        await append(file, { type: 'verified', step });
        return status({ ...log, intent: undefined, receipt: undefined, ...(onLocal ? { localCopies: mappings } : { copies: mappings }) });
      }
      if (shouldStop()) return status(log);
      const sent = await send(file, step, unit, verified, copy, log.intent, false, onLocal);
      if (!sent.receipt) return sent.state === 'mirror_recovery' ? progress(sent.state, log) : sent;
      return status(log);
    } finally {
      await file.close();
    }
  }

  async function block(result) {
    if (!rebuild?.selection) return result;
    const log = await readJournal();
    if (status(log).state !== 'mirror_progress' &&
        !(result.issue?.code === 'telegram_rejected' && log?.selection && !log.blocked && awaitingReceipt(log))) return result;
    await saveRebuildBlock(journal, log, result.issue);
    return result;
  }

  async function handle(operation, input, client, { batchSize, shouldStop = () => false } = {}) {
    if (active) return { state: 'busy' };
    active = true;
    let advancing = false;
    let approval;
    try {
      if (operation === 'mirroraudit') {
        const { transport, posts } = await inspect(client);
        return { state: 'rebuild_audit', audit: auditRebuild(posts, await transport.readDestination(), input.record, rebuild.excludeIds) };
      }
      let previous = await readJournal();
      let result = status(previous);
      if (operation === 'repair-promote') {
        if (!rebuild?.repairOfTopicId || result.state !== 'mirror_done') return { state: 'rebuild_promote_blocked' };
        if (previous.promoted) return { state: 'rebuild_promoted' };
        const plan = await inspect(client);
        if ((await verifyResume(previous, client, plan)).state !== 'mirror_progress') return { state: 'rebuild_promote_blocked' };
        if (auditRebuild(plan.posts, await plan.transport.readPrevious()).preserve.length) return { state: 'rebuild_promote_blocked' };
        if (!await plan.transport.promoteRepair()) return { state: 'rebuild_promote_blocked' };
        const file = await openJournalAppend(journal, previous);
        try { await append(file, { type: 'promoted', step: previous.step }); }
        finally { await file.close(); }
        return { state: 'rebuild_promoted' };
      }
      const retryAt = previous?.retryAt;
      const time = now();
      if (operation === 'cleanup-preview' || operation === 'cleanup-commit') {
        if (!rebuild?.selection || !local || result.state !== 'mirror_done' ||
            !previous?.batch || previous.validated !== previous.units.length * 2 ||
            previous.evidence !== input.evidence) return { state: 'rebuild_cleanup_blocked' };
        const plan = await inspect(client, true);
        const topics = plan.transport.cleanupTargets(input.source);
        const total = topics.reduce((sum, topic) => sum + topic.ids.length, 0);
        if (!total || topics.some(topic => !topic.canDelete) || (input.closeOriginal && !plan.transport.closeOriginal) ||
            !matchesApproval(previous, plan) ||
            (await verifyResume(previous, client, plan)).state !== 'mirror_progress') return { state: 'rebuild_cleanup_blocked' };
        if (operation === 'cleanup-preview') {
          return { state: 'rebuild_cleanup_preview', topics: topics.map(({ id, title, ids }) => ({ id, title, ids })) };
        }
        if (!await sourceMatches(plan)) return { state: 'rebuild_cleanup_blocked' };
        let deleted = 0;
        for (const topic of topics) {
          for (let offset = 0; offset < topic.ids.length; offset += 100) {
            const ids = topic.ids.slice(offset, offset + 100);
            try {
              const count = await topic.remove(ids);
              deleted += count;
              if (count !== ids.length) return { state: 'rebuild_cleanup_partial', deleted, total };
            } catch {
              return { state: 'rebuild_cleanup_partial', deleted, total };
            }
          }
        }
        let originalTopic;
        if (input.closeOriginal) {
          try { originalTopic = await plan.transport.closeOriginal(); }
          catch { originalTopic = 'unverified'; }
        }
        return { state: 'rebuild_cleanup_done', deleted, total, ...(originalTopic && { originalTopic }) };
      }
      if (operation === 'mirrorresume') {
        if (!rebuild?.selection || !previous?.selection || previous.scope !== scope || result.state === 'mirror_done') {
          return { state: 'mirror_changed', issue: { side: 'journal', code: 'rebuild_pending' } };
        }
        if (retryAt > time) return { state: 'rate_limited', retryAt, retryAfter: Math.ceil((retryAt - time) / 1000) };
        const checked = await verifyResume(previous, client);
        // Keep status polling and restarted readers on the latest observed conflict.
        if (checked.state === 'mirror_changed' && previous.blocked &&
            digest(previous.blocked.issue ?? null) !== digest(checked.issue)) {
          const file = await openJournalAppend(journal, previous);
          try { await append(file, { type: 'blocked', step: previous.step, issue: checked.issue }); }
          finally { await file.close(); }
        }
        return checked;
      }
      if (['mirror_progress', 'mirror_recovery'].includes(result.state) &&
          (operation === 'mirrorstatus' || operation === 'mirrornext') && retryAt > time) {
        return { state: 'rate_limited', retryAt, retryAfter: Math.ceil((retryAt - time) / 1000) };
      }
      // An empty destination can be reviewed again. Keep its completed journal in place until a matching plan is approved.
      let emptied;
      let redoAt;
      const approvingRedo = operation === 'mirrorapprove' && pending?.redoAt !== undefined &&
        pending.redoAt === previous?.at && pending.approval === input.approval && input.confirm === true &&
        (pending.authorized || pending.expiresAt > now());
      if (rebuild && result.state === 'mirror_done' && previous && (operation === 'mirrorpreview' || approvingRedo)) {
        const plan = await inspect(client);
        cached = { client, plan, at: now() };
        const occupied = await occupiedDestinations(plan, true);
        if (occupied.length) {
          if (occupied.length === (local ? 2 : 1) &&
              (await verifyResume(previous, client, plan)).state === 'mirror_progress') return result;
          return occupiedResult(operation, occupied);
        }
        redoAt = previous.at;
        previous = null;
        result = status(previous);
        emptied = plan;
      }
      const recoverable = operation === 'mirrornext' && previous?.batch && !previous.blocked && result.state === 'mirror_recovery';
      if (operation === 'mirrorstatus' || (!recoverable && !['mirror_idle', 'mirror_progress'].includes(result.state))) return result;
      if (operation === 'mirrornext') {
        if (!previous) return result;
        advancing = Boolean(ordered);
        const reused = previous.batch ? reusablePlan(client, planReuseMs) : undefined;
        const plan = reused ?? await inspect(client);
        if (!matchesApproval(previous, plan)) {
          throw new MirrorPreflightError('source', 'selection_changed');
        }
        if (!reused) cached = { client, plan, at: now() };
        const nextResult = await (previous.batch ? nextBatch(previous, plan, batchSize, shouldStop) : next(previous, plan, shouldStop));
        return nextResult.state === 'mirror_changed' ? await block(nextResult) : nextResult;
      }
      if (previous) return result;

      approval = pending;
      pending = undefined;
      if (operation === 'mirrorapprove' && (!approval || input.confirm !== true ||
          approval.approval !== input.approval || (!approval.authorized && approval.expiresAt <= now()))) return { state: 'mirror_changed' };
      await checkReservation();
      if (operation === 'mirrorapprove' && rebuild?.order) approval.authorized = true;
      const reused = emptied ?? (operation === 'mirrorapprove' && rebuild?.order ? reusablePlan(client, approvalReuseMs) : undefined);
      const plan = reused ?? await inspect(client);
      if (rebuild?.repairOfTopicId && auditRebuild(plan.posts, await plan.transport.readPrevious()).preserve.length) {
        return { state: operation === 'mirrorpreview' ? 'mirror_ineligible' : 'mirror_changed',
          issue: { side: 'destination', code: 'selection_changed' } };
      }
      if (!reused) cached = { client, plan, at: now() };
      // A letter is always written into empty topics: every destination that still holds posts is named.
      const occupied = emptied ? [] : await occupiedDestinations(plan, Boolean(rebuild));
      if (occupied.length && rebuild) return occupiedResult(operation, occupied);
      if (occupied.length) throw new MirrorPreflightError(occupied[0], 'destination_not_empty');
      if (operation === 'mirrorapprove') {
        if (plan.evidence !== approval.evidence || (!approval.authorized && approval.expiresAt <= now())) {
          return { state: 'mirror_changed' };
        }
        if (approvingRedo) await setFinishedAside();
        return await approve(approval, plan);
      }
      pending = { approval: randomBytes(32).toString('base64url'), expiresAt: now() + approvalTtl, evidence: plan.evidence,
        ...(redoAt !== undefined && { redoAt }) };
      return { state: 'mirror_preview', mirror: { approval: pending.approval, expiresAt: pending.expiresAt,
        total: plan.posts.length, source: plan.transport.sourceTitle, destination: plan.transport.destinationTitle,
        ...(local && { localDestination: plan.transport.local.title }),
        posts: plan.posts.map(({ id, contents, message, detachedReplyTo }) => ({ id, kind: contents.kind,
          ...(detachedReplyTo !== undefined && { detachedReplyTo }),
          label: message.entities?.some(entity => entity.className === 'MessageEntitySpoiler') ? '' : contents.filename || contents.text })) } };
    } catch (error) {
      const seconds = telegramWaitSeconds(error);
      if (!seconds) cached = verified = verification = undefined;
      const scope = error?.rheaScope === 'write' ? 'write' : 'read';
      if (advancing && seconds) {
        const latest = await readJournal();
        const checkpoint = status(latest);
        if (!['mirror_progress', 'mirror_recovery'].includes(checkpoint.state)) return checkpoint;
        if (!latest || latest === 'other_plan') return checkpoint;
        const time = now();
        const retryAt = Math.max(latest.retryAt, time + seconds * 1000);
        if (retryAt > latest.retryAt) {
          const file = await openJournalAppend(journal, latest);
          try { await append(file, { type: 'cooldown', step: latest.step, until: retryAt }); }
          finally { await file.close(); }
        }
        return { state: 'rate_limited', retryAt, retryAfter: Math.ceil((retryAt - time) / 1000), scope, verification: error.rheaVerification };
      }
      if (seconds && operation === 'mirrorapprove' && approval?.authorized) pending = approval;
      if (!(error instanceof MirrorPreflightError)) throw error;
      const result = { state: operation === 'mirrorpreview' ? 'mirror_ineligible' : 'mirror_changed', issue: error.issue };
      return advancing ? await block(result) : result;
    } finally {
      active = false;
    }
  }

  return { handle, reset() { pending = cached = verified = verification = undefined; } };
}
