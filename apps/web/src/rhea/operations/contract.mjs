import { forumId, forumResponse } from '../library/forum-contract.mjs';

export const operationStates = ['queued', 'running', 'waiting_connector', 'waiting_telegram',
  'partial', 'interrupted', 'paused', 'cancelling', 'cancelled', 'completed', 'failed'];
export const activeStates = new Set(['queued', 'running', 'waiting_connector', 'waiting_telegram', 'cancelling']);
export const recoverableStates = new Set(['partial', 'interrupted', 'paused']);
export const operationId = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

const integer = (value, max) => /^(0|[1-9][0-9]{0,7})$/.test(value ?? '') && Number(value) <= max;
// The storage generations a page index refers to (segmented readers only): 'b<n>' baseline, 'c<n>' candidate.
export const operationView = value => typeof value === 'string' && /^(?:none|v1|(?:b[1-9][0-9]{0,7})?(?:c[1-9][0-9]{0,7})?)$/.test(value) && value !== '';
const storageStatuses = ['ok', 'migration_not_authorized', 'migration_pending', 'migration_blocked', 'integrity_failed', 'read_only'];
export function operationQuery(params) {
  const query = Object.fromEntries(params);
  if ([...params].length !== Object.keys(query).length) return null;
  const keys = Object.keys(query);
  if (query.id !== undefined) {
    if (!operationId(query.id) || keys.some(key => !['id', 'page', 'runId', 'view'].includes(key))) return null;
    if (query.page !== undefined && (!integer(query.page, 2048) || !operationId(query.runId))) return null;
    // A view pins a page request to the generations it was listed from; a reader answers Conflict if they changed.
    if (query.view !== undefined && (query.page === undefined || !operationView(query.view))) return null;
    if (query.page === undefined && query.runId !== undefined) return null;
    return query;
  }
  if (keys.some(key => !['state', 'module', 'offset'].includes(key)) ||
      (query.state !== undefined && !operationStates.includes(query.state)) ||
      (query.module !== undefined && query.module !== 'telegram') ||
      (query.offset !== undefined && !integer(query.offset, 96))) return null;
  return query;
}

export function operationCommand(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { action, id, runId, origin, topicId, key } = value;
  const keys = Object.keys(value);
  if (action === 'start') {
    if (!operationId(key) || !['primary', 'backup'].includes(origin) ||
        (topicId !== undefined && (origin !== 'primary' || !forumId(topicId))) ||
        keys.some(k => !['action', 'key', 'origin', 'topicId'].includes(k))) return null;
    return { action, key, origin, ...(topicId !== undefined && { topicId }) };
  }
  if (!['pause', 'cancel', 'resume', 'retry', 'dismiss'].includes(action) ||
      !operationId(id) || !operationId(runId) || keys.length !== 3) return null;
  return { action, id, runId };
}

const reasons = [
  'busy', 'rate_limited', 'disconnected', 'not_allowed', 'expired', 'forum_disabled', 'forum_unavailable',
  'forum_changed', 'forum_cursor_invalid', 'connector_unavailable', 'storage_limit', 'page_limit', 'reader_restarted',
];
const actions = ['pause', 'cancel', 'resume', 'retry', 'dismiss'];
export function operationSummary(value) {
  if (!operationId(value?.id) || !operationId(value.runId) || value.module !== 'telegram' ||
      value.kind !== 'inventory' || !operationStates.includes(value.state) ||
      !['primary', 'backup'].includes(value.origin) || (value.topicId !== undefined && !forumId(value.topicId)) ||
      !['not_queried', 'partial', 'verified', 'empty', 'blocked', 'unavailable'].includes(value.coverage) ||
      ['processed', 'pages', 'version', 'createdAt', 'updatedAt'].some(key => !Number.isSafeInteger(value[key]) || value[key] < 0) ||
      !Array.isArray(value.actions) || value.actions.some(action => !actions.includes(action))) return null;
  return {
    id: value.id, runId: value.runId, module: value.module, kind: value.kind, state: value.state, origin: value.origin,
    ...(value.topicId !== undefined && { topicId: value.topicId }),
    coverage: value.coverage, processed: value.processed, pages: value.pages, version: value.version,
    createdAt: value.createdAt, updatedAt: value.updatedAt, actions: value.actions,
    ...(operationId(value.prior?.runId) && Number.isSafeInteger(value.prior.count) && value.prior.count >= 0 &&
      Number.isSafeInteger(value.prior.pages) && value.prior.pages >= 0 && value.prior.pages <= value.pages &&
      { prior: { runId: value.prior.runId, count: value.prior.count, pages: value.prior.pages } }),
    ...(Number.isSafeInteger(value.waitUntil) && { waitUntil: value.waitUntil }),
    ...(reasons.includes(value.reason) && { reason: value.reason }),
    ...(operationView(value.view) && { view: value.view }),
    ...(storageStatuses.includes(value.storage?.status) && [1, 2].includes(value.storage.format) && { storage: {
      status: value.storage.status, format: value.storage.format,
      ...(Number.isSafeInteger(value.storage.baseline) && value.storage.baseline > 0 && { baseline: value.storage.baseline }),
      ...(typeof value.storage.confirmed === 'boolean' && { confirmed: value.storage.confirmed }),
      ...(Number.isSafeInteger(value.storage.candidate) && value.storage.candidate > 0 && { candidate: value.storage.candidate }),
    } }),
  };
}

export function operationPayload(value, query, command) {
  if (!value || typeof value !== 'object') return null;
  if (value.error) return ['invalid_request', 'not_allowed', 'not_found', 'conflict', 'capacity', 'rate_limited',
    'unavailable', 'unsupported_reader'].includes(value.error) ? { error: value.error } : null;
  if (query && !query.id) {
    if (!Array.isArray(value.operations) || value.operations.length > 20 || !Number.isSafeInteger(value.active) ||
        value.active < 0 || !(value.next === null || integer(String(value.next), 96))) return null;
    const operations = value.operations.map(operationSummary);
    return operations.every(Boolean) ? { operations, next: value.next, active: value.active } : null;
  }
  const operation = operationSummary(value.operation);
  if (!operation || ((query?.id ?? command?.id) && operation.id !== (query?.id ?? command?.id))) return null;
  if (command?.action === 'start' && (operation.origin !== command.origin || operation.topicId !== command.topicId)) return null;
  if (query?.page === undefined) return { operation };
  if (operation.runId !== query.runId || !value.page || !['forum_topics', 'forum_page'].includes(value.page.state)) return null;
  const forum = forumResponse(value.page.state, value.page.forum);
  if (!forum || (operation.topicId === undefined ? value.page.state !== 'forum_topics' ||
      forum.scope !== (operation.origin === 'backup' ? 'backup' : undefined) : forum.topicId !== operation.topicId)) return null;
  // The cursor is only useful inside the reader.
  return { operation, page: { state: value.page.state, forum: { ...forum, next: null } } };
}

export function operationReply(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}
