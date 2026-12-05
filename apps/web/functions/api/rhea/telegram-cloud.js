import { boundedBytes, cloudChunk, cloudInput, cloudOperations, cloudPart, cloudPartsPerRequest, cloudResponseLimit, cloudResult } from '../../../src/rhea/cloud/contract.mjs';
import { boundedTelegramJson } from '../../../src/rhea/library/telegram-contract.mjs';
import { connector } from './telegram-mtproto.js';

// The browser's only door to the Telegram cloud. Everything it sends is rebuilt from validated input; nothing
// from the browser's headers, cookies or query string reaches the connector.
export async function cloudPage({ request, data, env }, fetcher = fetch) {
  const actor = data.cloudflareAccess?.JWT?.payload?.sub;
  if (typeof actor !== 'string' || !actor) return cloudResult('access_required');
  const url = new URL(request.url);
  const params = new URLSearchParams(url.searchParams);
  const operation = params.get('op');
  params.delete('op');
  if (!Object.hasOwn(cloudOperations, operation) || cloudOperations[operation] !== request.method) return cloudResult('method_not_allowed');
  const upload = operation === 'uploadpart';
  if (request.method === 'POST') {
    const origin = request.headers.get('Origin');
    const sameOrigin = origin === url.origin || ((!origin || origin === 'null') && request.headers.get('Sec-Fetch-Site') === 'same-origin');
    if (!sameOrigin) return cloudResult('not_allowed');
    const type = request.headers.get('Content-Type') ?? '';
    if (!(upload ? /^application\/octet-stream(?:[; ]|$)/i : /^application\/json(?:[; ]|$)/i).test(type)) return cloudResult('invalid_request');
  }
  const config = connector(env);
  if (!config) return cloudResult('unconfigured');

  let value;
  let bytes;
  try {
    if (upload) bytes = await boundedBytes(request, cloudPart * cloudPartsPerRequest);
    else if (request.method === 'POST') value = await boundedTelegramJson(request, 2048);
  } catch {
    return cloudResult('invalid_request');
  }
  const input = cloudInput(operation, params, value);
  if (!input || (upload && !bytes.length)) return cloudResult('invalid_request');

  const query = new URLSearchParams();
  if (request.method === 'GET') for (const [key, item] of Object.entries(input)) query.set(key, String(item));
  if (upload) { query.set('id', input.id); query.set('index', String(input.index)); }
  try {
    const result = await fetcher(config.origin + '/v1/cloud/' + operation + (query.size ? '?' + query : ''), {
      method: request.method, redirect: 'manual', signal: AbortSignal.timeout(26_000),
      headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': actor,
        'CF-Access-Client-Id': config.clientId, 'CF-Access-Client-Secret': config.clientSecret,
        ...(request.method === 'POST' ? { 'Content-Type': upload ? 'application/octet-stream' : 'application/json' } : {}) },
      ...(upload ? { body: bytes } : request.method === 'POST' ? { body: JSON.stringify(input) } : {}),
    });
    if (result.status >= 300 && result.status < 400) return cloudResult('unavailable');
    if (operation === 'download' && result.status === 200 &&
        /^application\/octet-stream(?:[; ]|$)/i.test(result.headers.get('Content-Type') ?? '')) {
      const size = Number(result.headers.get('X-Cloud-Size'));
      const body = await boundedBytes(result, cloudChunk);
      if (!Number.isSafeInteger(size) || size < 0 || body.length > input.length || input.offset + body.length > size ||
          (body.length !== Math.min(input.length, size - input.offset))) return cloudResult('unavailable');
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.length), 'X-Cloud-Size': String(size), 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff' } });
    }
    const payload = await boundedTelegramJson(result, cloudResponseLimit);
    const safe = cloudResult(payload?.state, payload ?? {}, operation);
    return safe.status === result.status ? safe : cloudResult('unavailable');
  } catch {
    return cloudResult('unavailable');
  }
}

export function onRequest(context) {
  return cloudPage(context);
}
