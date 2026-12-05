import { createHash, createHmac } from 'node:crypto';
import { compareCatalogCopies } from '../src/rhea/cloud/catalog.mjs';
import { titleSortKey } from '../src/rhea/library/catalog.mjs';

const sampleLimit = 12;
const shape = file => [file.media, file.name, file.size, file.mime, file.caption ?? ''];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const alphabet = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
const compareTitles = (a, b) => alphabet.compare(titleSortKey(a.title || a.name), titleSortKey(b.title || b.name));
const albumGroups = files => {
  const groups = new Map();
  for (const file of files) {
    const key = file.album ?? 'message:' + file.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  return [...groups.values()];
};

// Pure planning for one explicitly mapped pair of topics. No API route or command runs it.
export function planCloudSample({ origin, destination, selected, sameEdition = false }) {
  if (!origin?.complete || !destination?.complete || destination.source !== 'hosting' ||
      !origin.group || !destination.group || origin.group === destination.group ||
      !Number.isSafeInteger(origin.topic) || origin.topic < 1 || !Number.isSafeInteger(destination.topic) || destination.topic < 2 ||
      origin.protected || destination.protected || !origin.canRead || !destination.canSendDocuments ||
      !Array.isArray(selected) || !selected.length || selected.length > sampleLimit || new Set(selected).size !== selected.length) {
    return { state: 'inconclusive' };
  }
  const comparison = compareCatalogCopies(origin, destination, { sameEdition });
  if (comparison.state !== 'compared') return { state: 'inconclusive' };
  const missing = new Set(comparison.missing.map(file => file.id));
  const targetGroups = albumGroups([...destination.files].sort((a, b) => a.id - b.id));
  const ordered = [...origin.files].sort((a, b) => a.id - b.id);
  const ids = new Set(selected);
  const groups = albumGroups(ordered).filter(files => files.some(file => ids.has(file.id)));
  if (groups.flat().length !== selected.length || groups.flat().some(file => file.protected || !file.media || !ids.has(file.id))) {
    return { state: 'needs_review' };
  }
  const known = new Set(targetGroups.map(files => hash(files.map(shape))));
  const batches = [];
  let tail = targetGroups.at(-1)?.[0];
  groups.sort((a, b) => compareTitles(a[0], b[0]));
  for (const files of groups) {
    const expected = files.map(shape);
    const fingerprint = hash(expected);
    if (known.has(fingerprint)) continue;
    // A partial album, changed caption/name, or alternate physical copy must be reconciled by the operator.
    if (files.some(file => !missing.has(file.id))) return { state: 'needs_review' };
    if (tail && compareTitles(tail, files[0]) > 0) return { state: 'needs_review', reason: 'destination_order' };
    const messages = files.map(file => file.id);
    const id = hash([origin.group, origin.topic, destination.group, destination.topic, messages, expected]);
    batches.push({ id, messages, expected });
    known.add(fingerprint);
    tail = files[0];
  }
  return { state: 'preview', origin: { group: origin.group, topic: origin.topic },
    destination: { group: destination.group, topic: destination.topic }, batches };
}

// Internal adapter contract. Forward by IDs, with no file-byte read/upload fallback.
// The caller owns authorization, storage for the journal and verified topic/message lookup.
export async function runCloudSample(plan, { approved, journal, inspect, forward, key, signal, now = Date.now }) {
  if (!approved || plan.state !== 'preview') return { state: 'awaiting_approval' };
  for (const batch of plan.batches) {
    if (signal?.aborted) return { state: 'cancelled' };
    const previous = await journal.read(batch.id);
    if (previous?.state === 'confirmed') continue;
    if (previous?.retryAt > now()) return { state: 'waiting', retryAt: previous.retryAt };
    const observed = await inspect(plan, batch);
    if (observed?.state === 'confirmed') {
      await journal.write(batch.id, { state: 'confirmed', receipt: observed.receipt });
      continue;
    }
    if (observed?.state !== 'absent' || previous?.state === 'sending') return { state: 'needs_review' };
    if (signal?.aborted) return { state: 'cancelled' };
    const randomIds = batch.messages.map(id => createHmac('sha256', key).update(batch.id + ':' + id).digest().readBigInt64LE());
    await journal.write(batch.id, { state: 'sending' });
    try {
      await forward({ origin: plan.origin, destination: plan.destination, messages: batch.messages, randomIds });
    } catch (error) {
      const seconds = /^FLOOD_WAIT_(\d{1,8})$/.exec(error?.errorMessage ?? '')?.[1];
      if (!seconds || Number(seconds) < 1) return { state: 'needs_review' };
      const retryAt = now() + Number(seconds) * 1000;
      await journal.write(batch.id, { state: 'waiting', retryAt });
      return { state: 'waiting', retryAt };
    }
    const confirmed = await inspect(plan, batch);
    if (confirmed?.state !== 'confirmed') return { state: 'needs_review' };
    await journal.write(batch.id, { state: 'confirmed', receipt: confirmed.receipt });
  }
  return { state: 'complete' };
}

// This adapter accepts only the two separately verified peers and their mapped topics.
// It is deliberately not registered in the HTTP reader or any live command.
export function bindCloudForward({ Api, invoke, origin, destination }) {
  const matches = (expected, location) => expected.group === location.group && expected.topic === location.topic;
  return ({ origin: from, destination: to, messages, randomIds }) => {
    if (!matches(origin, from) || !matches(destination, to) || !origin.peer || !destination.peer ||
        !origin.canRead || !destination.canSendDocuments || origin.protected || destination.protected) {
      throw new Error('Transfer scope was not verified.');
    }
    return invoke(new Api.messages.ForwardMessages({ fromPeer: origin.peer, toPeer: destination.peer,
      id: messages, randomId: randomIds, topMsgId: destination.topic, silent: true }), { maxRetryCount: 0 });
  };
}
