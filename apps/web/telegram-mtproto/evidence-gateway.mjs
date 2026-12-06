// Secure Evidence Gateway (Foundation III-C): the only service interface to inventory evidence. Read-only: it
// can list confirmed, completed traversals of approved scopes and return one page of one of them. It cannot
// reach any other maintenance function (prune, export, migration, checkpoints, deletion, reconstruction) or any
// Telegram write.
//
// Authentication: its own key (never the connector key), proved by an HMAC over the request with a timestamp
// and a single-use nonce; Cloudflare Access service auth in front of the reader is a separate, outer check.
// Authorization: the scope must be on this reader's approved list, belong to the configured owner and forum,
// and the owner must be able to read that forum now (`forumaccess`), checked on every page request.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { operationId as validOperationId } from '../src/rhea/operations/contract.mjs';

export const gatewayContract = 'rhea-evidence-gateway-v1';
export const evidenceFormat = 'rhea-inventory-evidence-v2';
// Incremental evidence (Foundation III-F). Announced in discovery; a client that does not see it never asks for deltas.
export const deltaFormat = 'rhea-inventory-delta-v1';
export const gatewayCapabilities = ['delta-v1'];
const clockSkewMs = 60_000;
const nonceTtlMs = 2 * clockSkewMs;
const maxNonces = 10_000;
const maxResponseBytes = 2 * 1024 * 1024;
const requestsPerMinute = 120;
const failuresPerMinute = 20;

export const evidenceScopeKey = ({ kind, origin, channelId, topicId }) =>
  kind + ':' + origin + ':' + channelId + (kind === 'publications' ? ':' + topicId : '');
const scopePattern = /^(?:directory:(?:primary|backup):[1-9][0-9]{0,18}|publications:(?:primary|backup):[1-9][0-9]{0,18}:[1-9][0-9]{0,9})$/;

// From the reader's environment. Disabled (null) unless a dedicated key and at least one approved scope are set.
// RHEA_EVIDENCE_GATEWAY_KEY: 43 base64url characters, different from the connector key.
// RHEA_EVIDENCE_SCOPES: comma-separated scope keys, e.g. "publications:primary:<channel>:<topic>".
export function evidenceGatewayConfig(env, { connectorKey, forum, backupForum } = {}) {
  const key = env.RHEA_EVIDENCE_GATEWAY_KEY;
  const list = (env.RHEA_EVIDENCE_SCOPES ?? '').split(',').map(item => item.trim()).filter(Boolean);
  if (!key && !list.length) return null;
  const channels = { primary: forum?.channelId, backup: backupForum?.channelId };
  const valid = /^[A-Za-z0-9_-]{43}$/.test(key ?? '') && key !== connectorKey && list.length > 0 &&
    list.every(item => scopePattern.test(item) && channels[item.split(':')[1]] === item.split(':')[2]);
  if (!valid) return { invalid: true };
  return { key, scopes: new Set(list) };
}

// The production server always uses this constructor. Key discovery is fixed to the configured
// Access team. Headers and JWT fields never select an issuer, key URL, or expected audience.
export function originEvidenceConfig(env, options) {
  const config = evidenceGatewayConfig(env, options);
  if (!config || config.invalid) return config;
  const issuer = env.RHEA_EVIDENCE_ACCESS_ISSUER;
  const audience = env.RHEA_EVIDENCE_ACCESS_AUD;
  const identity = env.RHEA_EVIDENCE_ACCESS_COMMON_NAME;
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer ?? '') ||
      !/^[a-f0-9]{64}$/.test(audience ?? '') || !identity || !env.RHEA_TELEGRAM_ACCESS_SUB) return { invalid: true };
  let keys;
  const ownerTag = createHash('sha256').update('rhea-evidence-owner:' + env.RHEA_TELEGRAM_ACCESS_SUB).digest('hex');
  return { ...config, ownerTag, verifyAssertion: async token => {
    if (!token) return false;
    const { createRemoteJWKSet, jwtVerify } = await import('jose');
    keys ??= createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 3000 });
    return verifyEvidenceAssertion(jwtVerify, token, keys, { issuer, audience, identity });
  } };
}

export async function verifyEvidenceAssertion(verify, token, keys, { issuer, audience, identity }) {
  const { payload } = await verify(token, keys, { issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat'] });
  return payload.common_name === identity;
}

// The string an HMAC covers: method, path with query, timestamp and nonce. Shared with the client.
export const signedString = (method, pathWithQuery, timestamp, nonce) => [method, pathWithQuery, timestamp, nonce].join('\n');
export const sign = (key, text) => createHmac('sha256', key).update(text).digest('base64url');
export const pageDigest = occurrences => createHash('sha256').update(JSON.stringify(occurrences)).digest('hex');

export function evidenceGateway({ config, maintenance, checkAccess, now = Date.now, log = () => {} }) {
  // A signature accepted before restart could be timestamped one skew window into the future.
  // Reject that entire timestamp range in this process, including after its warm-up.
  const lastPreviousTimestamp = now() + clockSkewMs;
  const nonces = new Map();
  let requests = [];
  let failures = [];

  const reply = (status, body, requestId) => {
    const text = JSON.stringify({ contract: gatewayContract, ...body });
    if (Buffer.byteLength(text) > maxResponseBytes) return reply(503, { error: 'unavailable' }, requestId);
    return new Response(text, { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Request-Id': requestId,
      ...(status === 200 && config?.ownerTag && { 'X-Rhea-Evidence-Owner': config.ownerTag }) } });
  };
  const fail = (status, error, requestId, reason) => {
    // Request ID, status and a reason only: never keys, signatures, scopes' content or titles.
    log({ requestId, status, error, ...(reason && { reason }) });
    return reply(status, { error }, requestId);
  };

  function authenticated(request, url) {
    const timestamp = request.headers.get('X-Rhea-Evidence-Timestamp') ?? '';
    const nonce = request.headers.get('X-Rhea-Evidence-Nonce') ?? '';
    const signature = request.headers.get('X-Rhea-Evidence-Signature') ?? '';
    if (!/^[0-9]{13}$/.test(timestamp) || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return 'malformed';
    if (Math.abs(now() - Number(timestamp)) > clockSkewMs) return 'clock';
    const expected = Buffer.from(sign(config.key, signedString(request.method, url.pathname + url.search, timestamp, nonce)));
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'signature';
    if (Number(timestamp) <= lastPreviousTimestamp) return 'warming';
    // Single use: a captured request cannot be replayed inside the clock window.
    for (const [value, at] of nonces) if (now() - at > nonceTtlMs) nonces.delete(value); else break;
    if (nonces.has(nonce)) return 'replay';
    if (nonces.size >= maxNonces) return 'busy';
    nonces.set(nonce, now());
    return null;
  }

  const approved = scope => config.scopes.has(evidenceScopeKey(scope));

  const pendingAccess = new Map();
  async function liveAccess(origin) {
    if (pendingAccess.has(origin)) return pendingAccess.get(origin);
    const pending = Promise.resolve().then(() => checkAccess(origin));
    pendingAccess.set(origin, pending);
    try {
      return await pending;
    } catch {
      return 'unavailable';
    } finally {
      pendingAccess.delete(origin);
    }
  }
  const accessFailure = (state, requestId) => state === 'busy' || state === 'rate_limited' ?
    fail(429, 'rate_limited', requestId, 'telegram') : state === 'not_allowed' || state === 'disconnected' || state === 'expired' ?
      fail(403, 'not_allowed', requestId, 'access') : fail(503, 'unavailable', requestId, 'access_unconfirmed');

  // Routes (GET only, no body):
  //   /v1/evidence                                   discovery
  //   /v1/evidence/access?scope=<scope key>          live access of an approved scope
  //   /v1/evidence/<operation>?page=N[&runId&generation&head]   one page, pinned to a watermark after page 0
  //   /v1/evidence/<operation>/delta/<delta>?page=N   one page of a completed delta of the current watermark
  async function handle(request, url) {
    const given = request.headers.get('X-Request-Id');
    const requestId = /^[0-9a-f-]{36}$/.test(given ?? '') ? given : randomUUID();
    if (!config || config.invalid) return fail(404, 'not_found', requestId, config?.invalid ? 'misconfigured' : 'disabled');
    requests = requests.filter(at => now() - at < 60_000);
    failures = failures.filter(at => now() - at < 60_000);

    if (request.method !== 'GET' || request.body) return fail(405, 'invalid_request', requestId);
    const problem = authenticated(request, url);
    if (problem) {
      if (problem === 'warming') return fail(503, 'unavailable', requestId, 'warming');
      if (failures.length >= failuresPerMinute) return reply(429, { error: 'rate_limited' }, requestId);
      failures.push(now());
      return fail(401, 'not_allowed', requestId, problem);
    }
    if (requests.length >= requestsPerMinute) return fail(429, 'rate_limited', requestId, 'gateway');
    requests.push(now());
    if (config.verifyAssertion) {
      let authorized = false;
      try { authorized = await config.verifyAssertion(request.headers.get('Cf-Access-Jwt-Assertion')); } catch {}
      if (!authorized) return fail(403, 'not_allowed', requestId, 'service_identity');
    }
    const params = url.searchParams;
    const path = url.pathname;
    if (path === '/v1/evidence') {
      if ([...params.keys()].length) return fail(400, 'invalid_request', requestId);
      // Discovery lists only scope identities, watermarks and counts: no titles, messages or cursors.
      const operations = await maintenance.evidenceIndex(approved);
      const origins = new Map();
      const visible = [];
      for (const item of operations) {
        if (!origins.has(item.scope.origin)) origins.set(item.scope.origin, await liveAccess(item.scope.origin));
        if (origins.get(item.scope.origin) === 'connected') visible.push(item);
      }
      const incremental = typeof maintenance.deltaEvidence === 'function';
      return reply(200, { operations: incremental ? visible : visible.map(({ deltas, ...item }) => item),
        ...(incremental && { capabilities: gatewayCapabilities }) }, requestId);
    }
    if (path === '/v1/evidence/access') {
      const scope = params.get('scope');
      if ([...params.keys()].length !== 1 || !scopePattern.test(scope ?? '')) return fail(400, 'invalid_request', requestId);
      if (!config.scopes.has(scope)) return fail(403, 'not_allowed', requestId, 'scope');
      const state = await liveAccess(scope.split(':')[1]);
      return state === 'connected' ? reply(200, { scope, allowed: true }, requestId) : accessFailure(state, requestId);
    }
    const deltaPath = /^\/v1\/evidence\/([0-9a-f-]{36})\/delta\/([0-9a-f-]{36})$/.exec(path);
    if (deltaPath) {
      if (typeof maintenance.deltaEvidence !== 'function') return fail(404, 'not_found', requestId, 'delta_unsupported');
      const [, operation, delta] = deltaPath;
      if (!validOperationId(operation) || !validOperationId(delta) || [...params.keys()].join(',') !== 'page' ||
          !/^(0|[1-9][0-9]{0,4})$/.test(params.get('page'))) return fail(400, 'invalid_request', requestId);
      // The operation must be an approved scope's completed traversal and the delta one of its listed deltas.
      const listed = (await maintenance.evidenceIndex(approved)).find(item => item.operationId === operation);
      if (!listed || !listed.deltas?.some(item => item.deltaId === delta)) return fail(404, 'not_found', requestId);
      const state = await liveAccess(listed.scope.origin);
      if (state !== 'connected') return accessFailure(state, requestId);
      const evidence = await maintenance.deltaEvidence(operation, { delta, page: Number(params.get('page')) });
      if (!evidence) return fail(404, 'not_found', requestId);
      if (evidence.format !== deltaFormat || evidenceScopeKey(evidence.scope) !== evidenceScopeKey(listed.scope) ||
          evidence.base?.runId !== listed.watermark.runId || evidence.base?.generation !== listed.watermark.generation ||
          evidence.base?.head !== listed.watermark.head) return fail(409, 'stale', requestId, 'base_changed');
      return reply(200, { operationId: operation, evidence: { ...evidence, digest: pageDigest(evidence.occurrences) } }, requestId);
    }
    const id = /^\/v1\/evidence\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (!id || !validOperationId(id)) return fail(404, 'not_found', requestId);
    const keys = [...params.keys()].sort().join(',');
    if (!['page', 'generation,head,page,runId'].includes(keys)) return fail(400, 'invalid_request', requestId);
    const page = Number(params.get('page'));
    if (!/^(0|[1-9][0-9]{0,4})$/.test(params.get('page'))) return fail(400, 'invalid_request', requestId);
    const watermark = params.has('runId') ? { runId: params.get('runId'), generation: Number(params.get('generation')), head: params.get('head') } : undefined;
    if (watermark && (!/^[0-9a-f-]{36}$/.test(watermark.runId) || !/^[1-9][0-9]{0,8}$/.test(params.get('generation')) ||
      !/^(?:[0-9a-f]{64}|)$/.test(watermark.head))) return fail(400, 'invalid_request', requestId);
    if (page > 0 && !watermark) return fail(400, 'invalid_request', requestId, 'watermark_required');
    // The operation must be an approved scope's completed traversal: checked before any access or content.
    const listed = (await maintenance.evidenceIndex(approved)).find(item => item.operationId === id);
    if (!listed) return fail(404, 'not_found', requestId);
    const state = await liveAccess(listed.scope.origin);
    if (state !== 'connected') return accessFailure(state, requestId);
    const evidence = await maintenance.evidence(id, { page, ...(watermark && { watermark: { ...watermark, head: watermark.head || null } }) });
    if (!evidence) return fail(404, 'not_found', requestId);
    if (evidence.stale) return reply(409, { error: 'stale', watermark: evidence.watermark }, requestId);
    // The scope is checked again against the content (the approved list may have been read before a change).
    if (evidenceScopeKey({ ...evidence.scope, channelId: evidence.scope.channelId }) !== evidenceScopeKey(listed.scope)) {
      return fail(409, 'stale', requestId, 'scope_changed');
    }
    return reply(200, { operationId: id, evidence: { ...evidence, digest: pageDigest(evidence.occurrences) } }, requestId);
  }

  return { handle };
}
