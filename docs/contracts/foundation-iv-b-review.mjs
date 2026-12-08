// Executable review contract for the Sol review host (Foundation IV-B). Specification fixture: it validates request
// and response shapes; authorization, idempotency and CAS are enforced by the library services it names
// (apps/web/convergence/recognition/{review,store}.mjs and apps/web/convergence/resolution/*.mjs).
//
// Host obligations (not checkable here):
// - Every route is behind owner authentication (Cloudflare Access) and builds the context server-side:
//   { principal, owner, authorized(principal, scopeKey), now, budget, sources }. Nothing in a request body can set
//   identity, owner, clock, budget or alias sources; unknown body fields are refused.
// - Only GET for reads; POST for writes, same-origin, no CORS. No MCP tool, no write route until homologated.
// - A response leaves the host only after the service's closing grant check passed (services return 'denied'
//   otherwise); conflict and denial responses carry no head, annotation or decision identifiers.

import { validLogicalRequest, entityPattern } from '../../apps/web/convergence/resolution/registry.mjs';
export const reviewContractVersion = 2;

export const operations = Object.freeze({
  queue: { method: 'GET', service: 'reviewQueueGroups', params: ['scopeKey', 'limit', 'after'], pagination: 'keyset (count, title)' },
  groupItems: { method: 'GET', service: 'reviewGroupItems', params: ['scopeKey', 'title', 'limit', 'after'], pagination: 'keyset (messageId)' },
  candidates: { method: 'GET', service: 'reviewItem', params: ['scopeKey', 'messageId'] },
  explain: { method: 'GET', service: 'explainAnnotation', params: ['scopeKey', 'annotationId'] },
  compare: { method: 'GET', service: 'reviewItem', params: ['scopeKey', 'messageId'], note: 'head and alternatives with confidence, rejected values, suggestions' },
  history: { method: 'GET', service: 'fieldHistory', params: ['scopeKey', 'messageId', 'field'] },
  confirm: { method: 'POST', service: 'decide', body: ['scopeKey', 'messageId', 'field', 'expected', 'annotationId', 'decisionId', 'reason'] },
  reject: { method: 'POST', service: 'decide', body: ['scopeKey', 'messageId', 'field', 'expected', 'annotationId', 'decisionId', 'reason'] },
  correct: { method: 'POST', service: 'decide', body: ['scopeKey', 'messageId', 'field', 'expected', 'value', 'candidate', 'run', 'seq', 'decisionId', 'reason'] },
  defer: { method: 'POST', service: 'deferItem', body: ['scopeKey', 'messageId', 'until', 'reason', 'clientKey'] },
  batch: { method: 'POST', service: 'decideBatch', body: ['scopeKey', 'batchKey', 'items'] },
  entity: { method: 'GET', service: 'entityView', params: ['entityId'] },
  entityDecision: { method: 'POST', service: 'logicalDecision', body: ['scopeKey', 'entityId', 'op', 'expectedVersion', 'clientKey', 'reason', '...op fields'] },
});

export const limits = Object.freeze({ queuePage: 50, queueMax: 200, batchMax: 100, reasonLength: 500, deferMaxDays: 90, searchScopes: 200, searchPage: 50 });
export const fields = Object.freeze(['work', 'alias', 'category', 'season', 'episode', 'absoluteEpisode', 'edition', 'release']);

// Every outcome a service can return. 'applied' and 'superseded' carry replay:true when they come from a receipt.
export const states = Object.freeze({
  success: ['applied', 'deferred', 'ok'],
  replay: ['applied', 'superseded'],
  errors: ['denied', 'invalid_request', 'conflict', 'not_found', 'evidence_changed', 'waiting_quota', 'not_confirmed'],
  batch: ['complete', 'partial', 'stopped', 'none_applied'],
  identity: ['active', 'merged', 'rejected'],
  annotation: ['provisional', 'ambiguous', 'confirmed', 'rejected'],
  reevaluation: ['reevaluation_available'],
});

// HTTP mapping for the host. A denial is 404 where existence itself is protected (entity, alias, annotation).
export const http = Object.freeze({ applied: 200, superseded: 200, deferred: 200, ok: 200, complete: 200, partial: 207, stopped: 207, none_applied: 207,
  denied: 403, invalid_request: 400, conflict: 409, not_found: 404, evidence_changed: 409, waiting_quota: 429, not_confirmed: 409 });

const text = (value, max = 240) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const positive = value => Number.isSafeInteger(value) && value > 0;
const optionalReason = value => value === undefined || value === null || text(value, limits.reasonLength);

// The host decodes integer parameters and the opaque pagination envelope before validation.
function validateRead(operation, spec, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !spec.params.includes(key))) return false;
  if (operation === 'entity') return typeof body.entityId === 'string' && entityPattern.test(body.entityId);
  if (!text(body.scopeKey)) return false;
  if (body.limit !== undefined && (!positive(body.limit) || body.limit > limits.queueMax)) return false;
  switch (operation) {
    case 'queue': return body.after == null || (typeof body.after === 'object' &&
      Object.keys(body.after).every(key => ['n','title'].includes(key)) && positive(body.after.n) &&
      typeof body.after.title === 'string' && body.after.title.length <= 240);
    case 'groupItems': return (body.title === null || text(body.title)) && (body.after === undefined ||
      (Number.isSafeInteger(body.after) && body.after >= 0));
    case 'candidates': case 'compare': return positive(body.messageId);
    case 'explain': return text(body.annotationId);
    case 'history': return positive(body.messageId) && fields.includes(body.field);
    default: return false;
  }
}
function validValue(field,value) {
  if (['episode','season','absoluteEpisode'].includes(field)) return Number.isSafeInteger(value) && value >= 0;
  if (field === 'category') return ['series','movie','ova','special','unclassified'].includes(value);
  return text(value);
}
// Request validation as the host must apply it before calling a service (the services validate again).
export function validateRequest(operation, body) {
  const spec = Object.hasOwn(operations, operation) && operations[operation];
  if (spec?.method === 'GET') return validateRead(operation, spec, body);
  if (!spec || spec.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) return false;
  const allowed = new Set(spec.body.filter(name => !name.startsWith('...')));
  if (operation !== 'entityDecision' && Object.keys(body).some(name => !allowed.has(name))) return false;
  if (!text(body.scopeKey)) return false;
  switch (operation) {
    case 'confirm': case 'reject':
      return positive(body.messageId) && fields.includes(body.field) && (body.expected === null || text(body.expected)) && text(body.annotationId) &&
        /^dec:[\w-]{3,64}$/.test(body.decisionId ?? '') && optionalReason(body.reason);
    case 'correct':
      return positive(body.messageId) && fields.includes(body.field) && (body.expected === null || text(body.expected)) &&
        validValue(body.field, body.value) && text(body.candidate) && text(body.run) && Number.isSafeInteger(body.seq) && body.seq >= 0 &&
        /^dec:[\w-]{3,64}$/.test(body.decisionId ?? '') && optionalReason(body.reason);
    case 'defer':
      return positive(body.messageId) && positive(body.until) && /^def:[\w-]{3,64}$/.test(body.clientKey ?? '') && optionalReason(body.reason);
    case 'batch':
      return /^[\w-]{3,40}$/.test(body.batchKey ?? '') && Array.isArray(body.items) && body.items.length > 0 && body.items.length <= limits.batchMax &&
        body.items.every(item => {
          if (!item || typeof item !== 'object' || !['confirm','reject','correct'].includes(item.action) ||
              ['scopeKey','decisionId'].some(key => Object.hasOwn(item, key))) return false;
          const {action, ...fields} = item;
          return validateRequest(action, {...fields, scopeKey: body.scopeKey, decisionId: 'dec:batch'});
        });
    case 'entityDecision':
      // Numbering and release require dedicated service adapters with additional evidence fences.
      return typeof body.entityId === 'string' && !['numbering', 'release'].includes(body.op) && validLogicalRequest(body);
    default: return false;
  }
}

// Response shape of reviewItem (candidates/compare).
export function validateReviewItem(item) {
  if (!item || !text(item.scope) || !positive(item.message) || (!item.fields || typeof item.fields !== 'object' || Array.isArray(item.fields)) || !Array.isArray(item.suggestions)) return false;
  return Object.entries(item.fields).every(([field, entry]) => fields.includes(field) && entry?.head && text(entry.head.decision) &&
    text(entry.head.annotation) && states.annotation.includes(entry.head.state) && typeof entry.head.human === 'boolean' &&
    Array.isArray(entry.alternatives) && entry.alternatives.every(alternative => text(alternative.annotation) && states.annotation.includes(alternative.state)) &&
    (entry.reevaluation === undefined || states.reevaluation.includes(entry.reevaluation.status)));
}

// Response shape of decideBatch: every item appears in exactly one list, and 'complete' means all applied now.
export function validateBatchReport(report, total) {
  if (!positive(total) || total > limits.batchMax || !report || !states.batch.includes(report.outcome) || report.total !== total) return false;
  const lists = [report.applied, report.conflicts, report.failed, report.notExecuted];
  if (!lists.every(list => Array.isArray(list) && list.every(item => item && Number.isSafeInteger(item.index)))) return false;
  const indexes = lists.flat().map(item => item.index).sort((a, b) => a - b);
  if (indexes.length !== total || indexes.some((index, position) => index !== position)) return false;
  if (!report.applied.every(item => ['applied','superseded'].includes(item.outcome))) return false;
  const complete = report.applied.length === total && report.applied.every(item => item.outcome === 'applied');
  if (complete) return report.outcome === 'complete';
  if (report.notExecuted.length) return report.outcome === 'stopped' && ['denied','waiting_quota'].includes(report.stoppedBy);
  return report.outcome === (report.applied.length ? 'partial' : 'none_applied');
}
