// Format v1 of durable inventory operations: one encrypted record per operation, rewritten whole at every page.
// Kept to read and verify records written by earlier readers, to serve them read-only when they cannot be
// migrated, and to export a v2 operation back to v1 before a rollback. Nothing here writes during normal work.
import { join } from 'node:path';
import { activeStates, recoverableStates } from '../src/rhea/operations/contract.mjs';
import { sessionStore } from './session-store.mjs';

export const v1Limits = { records: 96, recordBytes: 4 * 1024 * 1024, storeBytes: 24 * 1024 * 1024, pages: 2048 };
export const rowsOf = page => page.forum.posts ?? page.forum.topics;

export const legacyStore = (config, dir, id) => sessionStore(join(dir, id + '.enc'), config.encryptionKey,
  ['inventory-v1', config.actor, config.ownerId, id], v1Limits.recordBytes);

// What a stored v1 page shows (unchanged from the v1 reader).
export function projectedV1(record, index) {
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

export function actionsFor(state, reason) {
  const actions = [];
  if (activeStates.has(state) && state !== 'cancelling') actions.push('pause', 'cancel');
  if (recoverableStates.has(state)) {
    if (!['storage_limit', 'page_limit'].includes(reason)) actions.push('resume');
    actions.push('cancel');
  }
  if (['completed', 'failed', 'cancelled', 'partial'].includes(state)) actions.push('retry', 'dismiss');
  return actions;
}

// The v1 summary, field for field; used to prove that a migrated operation reports the same thing.
export function summaryV1(record) {
  const { id, runId, origin, topicId, state, coverage, ids, pages, version, createdAt, updatedAt, waitUntil, reason } = record;
  return { id, runId, module: 'telegram', kind: 'inventory', origin, topicId, state, coverage,
    ...(record.prior && { prior: record.prior }),
    processed: (record.confirmedIds ?? ids).length, pages: pages.length, version, createdAt, updatedAt, waitUntil, reason,
    actions: actionsFor(state, reason) };
}

// Splits a v1 record into the v2 generations that show the same pages: an earlier result (`baseline`) and the
// traversal in progress (`candidate`). Returns null when the record cannot be represented exactly.
export function generationsOfV1(record) {
  const pages = record.pages;
  if (record.reconciling) {
    const base = record.base ?? 0;
    return { baseline: pages.slice(0, base), candidate: pages.slice(base), baselineComplete: false };
  }
  if (record.confirmedIds) return { baseline: pages, candidate: null, baselineComplete: true };
  return { baseline: null, candidate: pages, baselineComplete: false };
}
