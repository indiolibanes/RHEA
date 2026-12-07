import { configuredOrigin } from '../../../src/rhea/deployment.mjs';
import { collectionContract } from '../../../convergence/collection.mjs';

const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
const reply = (status, state) => Response.json({ contract: collectionContract, state }, { status, headers });

// The enclosing Pages middleware verifies Access. A named binding serves the isolated
// read model; it is not a browser-facing URL or a production D1 binding.
export async function onRequest({ request, data, env }) {
  if (env.RHEA_PUBLISHED_COLLECTION_MODE !== 'isolated' || !env.RHEA_PUBLISHED_COLLECTION) {
    return reply(404, 'unsupported');
  }
  const actor = data.cloudflareAccess?.JWT?.payload?.sub;
  const url = new URL(request.url);
  const origin = configuredOrigin(env);
  const browserOrigin = request.headers.get('Origin');
  if (!actor || actor !== env.RHEA_PUBLISHED_COLLECTION_OWNER || !origin || origin !== url.origin ||
      (browserOrigin ? browserOrigin !== origin : request.headers.get('Sec-Fetch-Site') !== 'same-origin')) {
    return reply(403, 'access_unavailable');
  }
  if (request.method !== 'GET') return reply(405, 'invalid_request');
  if (request.url.length > 2048) return reply(400, 'invalid_request');
  try {
    const response = await env.RHEA_PUBLISHED_COLLECTION.fetch(new Request('https://collection.internal/read' + url.search, {
      method: 'GET', redirect: 'manual', headers: { 'X-Rhea-Collection-Actor': actor },
    }));
    if (![200, 400, 403, 404, 409, 503].includes(response.status) ||
        !response.headers.get('Content-Type')?.includes('application/json')) {
      return reply(503, 'unavailable');
    }
    return new Response(response.body, { status: response.status, headers: { ...headers, 'Content-Type': 'application/json' } });
  } catch {
    return reply(503, 'unavailable');
  }
}
