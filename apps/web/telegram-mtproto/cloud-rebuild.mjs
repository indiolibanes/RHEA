import { createHash, createHmac, randomBytes } from 'node:crypto';
import { open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { forumId, forumLetter } from '../src/rhea/library/forum-contract.mjs';
import { rebuildPublicationLimit } from '../src/rhea/library/organization-contract.mjs';
import { MirrorPreflightError, mirrorUnits, postDifference } from './mirror-messages.mjs';
import { hostingApproval, telegramWaitSeconds } from './mirror.mjs';

const namePattern = /^cloud-rebuild-[a-f0-9]{64}\.json$/;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const distinctIds = ids => ids.every(forumId) && new Set(ids).size === ids.length;
const blocked = code => ({ state: 'blocked', code });
const keyOf = (unit, parent) => digest([parent, unit.map(({ contents: { kind, text, mediaId } }) => [kind, text, mediaId])]);

function equivalent(source, target, parent) {
  return target?.length === source.length && source.every((post, i) => !postDifference(post, target[i], parent));
}

function indexUnits(units) {
  const index = new Map();
  for (const unit of units) {
    const key = keyOf(unit, unit[0].parent);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(unit);
  }
  return index;
}

function completeUnits(log) {
  if (log.validated !== log.units.length * 2 || log.blocked || log.copies.length !== log.total) return undefined;
  const bySource = new Map(log.localCopies.map(copy => [copy.sourceId, copy.destinationId]));
  const units = log.units.map(unit => unit.map(id => bySource.get(id)));
  return distinctIds(units.flat()) ? units : undefined;
}

// This queue consumes only durable receipts from an explicitly approved two-destination rebuild.
// It has no HTTP write route and never reads or writes file bytes.
export function cloudRebuildQueue(config, now = Date.now) {
  const directory = dirname(config.file);
  const scope = hostingApproval(config);
  const pathFor = id => join(directory, 'cloud-rebuild-' + id + '.json');
  const idFor = log => digest([scope, log.scope, log.evidence, log.at]);
  let cache;

  async function read(path) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function save(job) {
    const path = pathFor(job.id);
    const temp = path + '.' + randomBytes(8).toString('hex');
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(job));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, path);
      const dir = await open(directory, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    } finally {
      await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  function eligible(log) {
    const selection = log?.selection;
    return Boolean(scope && log?.hosting === scope && selection?.backupTopicId !== undefined && !selection.repairOfTopicId &&
      forumLetter(selection.letter) && forumId(selection.replacementTopicId) && selection.replacementTopicId > 1);
  }

  async function release(log) {
    if (!eligible(log)) return false;
    const id = idFor(log);
    if (await read(pathFor(id))) return false;
    const units = completeUnits(log);
    if (!units?.length) return false;
    await save({ id, scope, at: log.at, letter: log.selection.letter, topic: log.selection.replacementTopicId,
      state: 'pending', units, receipts: [] });
    return true;
  }

  async function next() {
    const candidates = await Promise.all((await readdir(directory)).filter(name => namePattern.test(name))
      .map(async name => {
        const job = await read(join(directory, name));
        return job?.scope === scope && job.state === 'pending' && pathFor(job.id) === join(directory, name) ? job : null;
      }));
    return candidates.filter(Boolean).sort((a, b) => a.at - b.at)[0];
  }

  async function advance(job, client, shouldYield) {
    if (job.retryAt > now()) return { state: 'pending' };
    if (!Array.isArray(job.units) || job.units.some(unit => !Array.isArray(unit) || unit.length < 1 || unit.length > 10) ||
        !distinctIds(job.units.flat()) || job.units.flat().length > rebuildPublicationLimit ||
        !Array.isArray(job.receipts) || job.receipts.length > job.units.length ||
        job.receipts.some((ids, index) => !Array.isArray(ids) || ids.length !== job.units[index].length) ||
        !distinctIds(job.receipts.flat())) return blocked('invalid_journal');
    const transport = await client.hostingMirror({ letter: job.letter, topic: job.topic, destinationTopic: job.destinationTopic });
    if (!transport) return blocked('topic_unavailable');
    if (job.destinationTopic === undefined) {
      job.destinationTopic = transport.destinationTopic;
      await save(job);
    }
    if (cache?.id !== job.id) {
      const approved = new Set(job.units.flat());
      const posts = (await transport.readSource()).filter(post => approved.has(post.id));
      const sourceUnits = mirrorUnits(posts);
      if (!sourceUnits || JSON.stringify(sourceUnits.map(unit => unit.map(post => post.id))) !== JSON.stringify(job.units)) {
        return blocked('source_changed');
      }
      const target = await transport.readDestination();
      const targetUnits = mirrorUnits(target);
      if (!targetUnits) return blocked('destination_changed');
      cache = { id: job.id, sourceUnits, index: indexUnits(targetUnits), targetCount: target.length };
    }

    const used = new Set(job.receipts.flat());
    const mapped = new Map(job.receipts.flatMap((unit, i) => unit.map((id, j) => [job.units[i][j], id])));
    const relation = unit => unit[0].parent === null ? null : mapped.get(unit[0].parent);
    // Keep the lease short so another use of the reader can proceed between batches.
    for (let n = 0; n < 12 && job.receipts.length < job.units.length && !shouldYield(); n++) {
      const unit = cache.sourceUnits[job.receipts.length];
      const parent = relation(unit);
      if (parent === undefined) return blocked('parent_missing');
      const key = keyOf(unit, parent);
      const existing = cache.index.get(key)?.find(posts => posts.every(post => !used.has(post.id)) && equivalent(unit, posts, parent));
      let ids = existing?.map(post => post.id);
      if (!ids) {
        if (job.sending) return blocked('receipt_unconfirmed');
        if (cache.targetCount + unit.length > rebuildPublicationLimit) return blocked('destination_limit');
        job.sending = true;
        await save(job);
        const randomIds = unit.map(post => createHmac('sha256', config.key).update(job.id + ':' + post.id).digest().readBigInt64LE());
        try {
          ids = await transport.copy(unit, randomIds, parent);
        } catch (error) {
          const seconds = telegramWaitSeconds(error);
          if (seconds) {
            job.sending = false;
            job.retryAt = now() + seconds * 1000;
            await save(job);
          }
          throw error;
        }
        if (!Array.isArray(ids) || ids.length !== unit.length || !distinctIds(ids) || ids.some(id => used.has(id))) {
          cache = undefined;
          return { state: 'pending' };
        }
        cache.targetCount += ids.length;
      }
      for (const [i, id] of ids.entries()) {
        used.add(id);
        mapped.set(unit[i].id, id);
      }
      job.receipts.push(ids);
      job.sending = false;
      delete job.retryAt;
      await save(job);
    }
    if (job.receipts.length < job.units.length || shouldYield()) return { state: 'pending' };

    const targetUnits = mirrorUnits(await transport.readDestination());
    const verified = new Map(targetUnits?.map(unit => [unit[0].id, unit]));
    if (!job.receipts.every((ids, i) => {
      const received = verified.get(ids[0]);
      return equivalent(cache.sourceUnits[i], received, relation(cache.sourceUnits[i])) &&
        ids.every((id, j) => received[j].id === id);
    })) return blocked('destination_changed');
    return { state: 'done' };
  }

  async function run(job, client, shouldYield = () => false) {
    try {
      const result = await advance(job, client, shouldYield);
      if (result.state !== 'pending') {
        cache = undefined;
        await save({ ...job, ...result, finishedAt: now() });
      }
      return result;
    } catch (error) {
      cache = undefined;
      if (!(error instanceof MirrorPreflightError)) throw error;
      const result = blocked(error.issue?.code ?? 'preflight_failed');
      await save({ ...job, ...result, finishedAt: now() });
      return result;
    }
  }

  return { release, next, run };
}
