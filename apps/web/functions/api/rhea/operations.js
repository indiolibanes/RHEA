import { boundedTelegramJson } from '../../../src/rhea/library/telegram-contract.mjs';
import { operationCommand, operationPayload, operationQuery, operationReply } from '../../../src/rhea/operations/contract.mjs';
import { connector } from './telegram-mtproto.js';

export async function operationsPage({ request, data, env }, fetcher = fetch) {
  const actor = data.cloudflareAccess?.JWT?.payload?.sub;
  if (typeof actor !== 'string' || !actor) return operationReply({ error: 'not_allowed' }, 403);
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin !== url.origin && (origin || request.headers.get('Sec-Fetch-Site') !== 'same-origin')) {
    return operationReply({ error: 'not_allowed' }, 403);
  }
  const query = request.method === 'GET' && operationQuery(url.searchParams);
  const command = request.method === 'POST' && !url.search && /^application\/json(?:[; ]|$)/i.test(request.headers.get('Content-Type') ?? '') &&
    operationCommand(await boundedTelegramJson(request, 1024).catch(() => null));
  if (!(query || command)) return operationReply({ error: 'invalid_request' }, 400);
  const config = connector(env);
  if (!config) return operationReply({ error: 'unavailable' }, 503);
  try {
    const response = await fetcher(config.origin + '/v1/operations' + (query ? url.search : ''), {
      method: request.method, redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + config.key, 'X-Rhea-Access-Subject': actor,
        'CF-Access-Client-Id': config.clientId, 'CF-Access-Client-Secret': config.clientSecret,
        ...(command && { 'Content-Type': 'application/json' }) },
      ...(command && { body: JSON.stringify(command) }),
    });
    const raw = await boundedTelegramJson(response, 512 * 1024);
    if (query && !url.search && response.status === 400 && raw?.state === 'invalid_request' &&
        Object.keys(raw).length === 1) return operationReply({ error: 'unsupported_reader' }, 501);
    const payload = operationPayload(raw, query, command);
    const statuses = { invalid_request: 400, not_allowed: 403, not_found: 404, conflict: 409, capacity: 409,
      rate_limited: 429, unavailable: 503 };
    if (payload && response.status === (payload.error ? statuses[payload.error] : 200)) {
      return operationReply(payload, response.status);
    }
  } catch {
    // Upstream errors never make the Access token or Telegram configuration visible.
  }
  return operationReply({ error: 'unavailable' }, 503);
}

export const onRequest = context => operationsPage(context);
