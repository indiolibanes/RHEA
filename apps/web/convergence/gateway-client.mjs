// Remote adapter (Foundation III-C): lets the existing importer read evidence through the reader's Secure Evidence
// Gateway. It runs in the Cloudflare importer; the reader holds no D1 credential.
//
// The gateway origin is fixed by configuration (never taken from a request or a response), redirects are refused,
// responses are size-limited and validated, each page's digest is checked, and every request is signed with the
// gateway key, a timestamp and a single-use nonce. Cloudflare Access service-token headers are added when set.
import { evidenceFormat } from './importer.mjs';

export const gatewayContract = 'rhea-evidence-gateway-v1';
export const deltaFormat = 'rhea-inventory-delta-v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxResponseBytes = 2 * 1024 * 1024;

export class GatewayError extends Error {
  constructor(code, { transient = false, status } = {}) {
    super(code);
    this.code = code;
    this.transient = transient;
    this.status = status;
  }
}

const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
async function hmac(key, text) {
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await subtle.sign('HMAC', material, new TextEncoder().encode(text)));
  return base64url(bytes);
}
async function sha256Hex(text) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}
const scopeKey = ({ kind, origin, channelId, topicId }) => kind + ':' + origin + ':' + channelId + (kind === 'publications' ? ':' + topicId : '');

// config: { origin: 'https://…' (fixed), key, accessClientId?, accessClientSecret? }
export function evidenceGatewayClient(config, { fetcher = fetch, now = Date.now, timeoutMs = 10_000, log = () => {} } = {}) {
  let origin;
  try {
    origin = new URL(config?.origin);
  } catch {
    origin = null;
  }
  if (!origin || origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.username ||
      !/^[A-Za-z0-9_-]{43}$/.test(config?.key ?? '')) {
    throw new TypeError('The evidence gateway needs a fixed https origin and a 43-character key.');
  }

  async function request(pathWithQuery) {
    const timestamp = String(now());
    const nonce = base64url(crypto.getRandomValues(new Uint8Array(24)));
    const requestId = crypto.randomUUID();
    const signature = await hmac(config.key, ['GET', pathWithQuery, timestamp, nonce].join('\n'));
    let response;
    try {
      response = await fetcher(origin.origin + pathWithQuery, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'X-Rhea-Evidence-Timestamp': timestamp, 'X-Rhea-Evidence-Nonce': nonce, 'X-Rhea-Evidence-Signature': signature,
          'X-Request-Id': requestId,
          ...(config.accessClientId && { 'CF-Access-Client-Id': config.accessClientId, 'CF-Access-Client-Secret': config.accessClientSecret }) },
      });
    } catch {
      // Network failure or timeout: nothing is known; the caller waits and retries later.
      log({ requestId, outcome: 'unreachable' });
      throw new GatewayError('unreachable', { transient: true });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      log({ requestId, outcome: 'redirect_refused', status: response.status });
      throw new GatewayError('redirect', { status: response.status });
    }
    const length = Number(response.headers.get('Content-Length') ?? 0);
    if (length > maxResponseBytes) {
      await response.body?.cancel();
      throw new GatewayError('too_large', { status: response.status });
    }
    let body;
    try {
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxResponseBytes) {
          await reader.cancel();
          throw new GatewayError('too_large', { status: response.status });
        }
        chunks.push(value);
      }
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.length; }
      body = JSON.parse(new TextDecoder().decode(joined));
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('malformed', { transient: response.status >= 500, status: response.status });
    }
    if (response.status === 200 && config.owner && response.headers.get('X-Rhea-Evidence-Owner') !==
        await sha256Hex('rhea-evidence-owner:' + config.owner)) throw new GatewayError('owner_changed', { status: 403 });
    if (body?.contract !== gatewayContract) throw new GatewayError('contract', { status: response.status });
    log({ requestId, status: response.status, ...(body.error && { error: 'gateway_rejected' }) });
    return { status: response.status, body };
  }

  const failure = ({ status, body }) => {
    if (status === 429 || status >= 500) return new GatewayError(body?.error ?? 'unavailable', { transient: true, status });
    return new GatewayError(body?.error ?? 'rejected', { status });
  };

  return {
    // Completed traversals of approved scopes: identities, watermarks and counts only.
    // Deltas are listed only when the gateway announces `delta-v1`: from an older gateway they are dropped, so an
    // older reader or gateway simply yields full evidence.
    async discover() {
      const result = await request('/v1/evidence');
      if (result.status !== 200 || !Array.isArray(result.body.operations)) throw failure(result);
      const incremental = Array.isArray(result.body.capabilities) && result.body.capabilities.includes('delta-v1');
      return result.body.operations.map(item => {
        if (!incremental || !Array.isArray(item?.deltas)) {
          const { deltas, ...rest } = item ?? {};
          return rest;
        }
        return { ...item, deltas: item.deltas.filter(delta => uuid.test(delta?.deltaId ?? '') && (delta.prev === null || uuid.test(delta.prev ?? '')) &&
          Number.isSafeInteger(delta.pages) && delta.pages >= 0 && Number.isSafeInteger(delta.count) && delta.count >= 0) };
      });
    },
    // One verified page of a completed delta: `null` when the gateway does not have it (an older gateway, a delta
    // retired by a newer traversal), `{ stale }` when its base is no longer the reader's confirmed watermark.
    async delta(operationId, deltaId, { page = 0 } = {}) {
      if (!uuid.test(operationId) || !uuid.test(deltaId) || !Number.isSafeInteger(page) || page < 0) throw new GatewayError('invalid_request');
      const result = await request('/v1/evidence/' + operationId + '/delta/' + deltaId + '?' + new URLSearchParams({ page: String(page) }));
      if (result.status === 409 && result.body.error === 'stale') return { stale: true };
      if (result.status === 404) return null;
      if (result.status !== 200) throw failure(result);
      const evidence = result.body.evidence;
      // Never read as a traversal: only the delta format, of this delta and page, is accepted here.
      if (result.body.operationId !== operationId || evidence?.format !== deltaFormat || evidence.kind !== 'delta' ||
          evidence.deltaId !== deltaId || evidence.page !== page || !Array.isArray(evidence.occurrences)) throw new GatewayError('malformed');
      if (await sha256Hex(JSON.stringify(evidence.occurrences)) !== evidence.digest) throw new GatewayError('digest');
      const { digest, ...rest } = evidence;
      return rest;
    },
    // The importer's `evidence(operationId, { page, watermark })`: one verified page, or `{ stale }`, or null.
    async evidence(operationId, { page = 0, watermark } = {}) {
      if (!/^[0-9a-f-]{36}$/.test(operationId) || !Number.isSafeInteger(page) || page < 0) throw new GatewayError('invalid_request');
      const query = new URLSearchParams({ page: String(page) });
      if (watermark) {
        query.set('runId', watermark.runId);
        query.set('generation', String(watermark.generation));
        query.set('head', watermark.head ?? '');
      }
      const result = await request('/v1/evidence/' + operationId + '?' + query);
      if (result.status === 409 && result.body.error === 'stale') return { stale: true, watermark: result.body.watermark };
      if (result.status === 404) return null;
      if (result.status !== 200) throw failure(result);
      const evidence = result.body.evidence;
      if (result.body.operationId !== operationId || evidence?.format !== evidenceFormat || !Array.isArray(evidence.occurrences) ||
          evidence.page !== page) throw new GatewayError('malformed');
      if (await sha256Hex(JSON.stringify(evidence.occurrences)) !== evidence.digest) throw new GatewayError('digest');
      const { digest, ...rest } = evidence;
      return rest;
    },
    // The importer's `access(scope)`: true, false (denied), or a transient GatewayError (unknown: wait).
    async access(scope) {
      const result = await request('/v1/evidence/access?' + new URLSearchParams({ scope: scopeKey(scope) }));
      if (result.status === 200) return result.body.allowed === true;
      if (result.status === 403 || result.status === 401 || result.status === 404) return false;
      throw failure(result);
    },
  };
}
