import { admission } from './admission.mjs';
import { externalRead } from './external-read.mjs';
import { DriveError } from '../drive-files.mjs';
import { driveLinks, durableId } from './drive-link.mjs';
import { organizationTools, organizeTool } from './organize.mjs';
import { proposals, writeTools } from './proposals.mjs';
import { acceptsRedirect, boundedText, configuration, decryptGoogle, digest, json, one, redirect, safeHeaders, timestamp } from './security.mjs';
import { storage } from './storage.mjs';
import { readTool, readTools, shield, validate } from './tools.mjs';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const codeVerifier = /^[A-Za-z0-9._~-]{43,128}$/;
const challengeFormat = /^[A-Za-z0-9_-]{43}$/;
const allowedOrigins = new Set(['https://chatgpt.com', 'https://claude.ai', 'https://claude.com']);
const jsonType = /^(application\/json)(?:\s*;.*)?$/i;
const formType = /^(application\/x-www-form-urlencoded)(?:\s*;.*)?$/i;
const oauthError = (error, status = 400) => json({ error }, status, { Pragma: 'no-cache' });
const rpc = (id, result) => json({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, status = 200) => json({ jsonrpc: '2.0', id, error: { code, message } }, status);
const safeId = id => typeof id === 'string' && id.length <= 160 || Number.isSafeInteger(id);
const scopes = cfg => [cfg.names.scope.read, cfg.names.scope.propose, ...(cfg.google ? [cfg.names.scope.organize] : [])];
function normalizeScope(scope, client, cfg) {
  const { read, propose, organize } = cfg.names.scope;
  if (scope == null) return read;
  const requested = new Set(scope.split(/\s+/).filter(Boolean));
  if (!requested.has(read)) return null;
  if (requested.size === 1) return read;
  if (requested.size !== 2) return null;
  if (client?.propose && requested.has(propose)) return cfg.names.readPropose;
  if (cfg.google && client?.organize && requested.has(organize)) return cfg.names.readOrganize;
  return null;
}
const hasScope = (grant, scope) => grant.scope?.split(' ').includes(scope);

function resourceMetadata(cfg) {
  return { resource: cfg.resource, authorization_servers: [cfg.origin], scopes_supported: scopes(cfg),
    bearer_methods_supported: ['header'], resource_name: 'RHEA' };
}

function serverMetadata(cfg) {
  return { issuer: cfg.origin, authorization_endpoint: cfg.origin + '/authorize',
    token_endpoint: cfg.origin + '/token', revocation_endpoint: cfg.origin + '/revoke',
    response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    client_id_metadata_document_supported: true, scopes_supported: scopes(cfg),
    authorization_response_iss_parameter_supported: true };
}

async function authorize(request, url, cfg, db) {
  if (!cfg.policy.configured) return oauthError('temporarily_unavailable', 503);
  if (url.href.length > 4096 || !await db.rate('authorize:' + (request.headers.get('CF-Connecting-IP') ?? 'local'), 30)) {
    return oauthError('temporarily_unavailable', 429);
  }
  const p = url.searchParams;
  const clientId = one(p, 'client_id'), client = cfg.clients.get(clientId);
  const callback = one(p, 'redirect_uri'), state = one(p, 'state'), challenge = one(p, 'code_challenge');
  const resource = one(p, 'resource');
  const scope = normalizeScope(one(p, 'scope'), client, cfg);
  if (!client && clientId?.endsWith('.apps.googleusercontent.com')) {
    return json({ error: 'invalid_request', error_description: 'Use a registered RHEA OAuth client. RHEA handles Google Drive OAuth.' }, 400);
  }
  if (!client || !acceptsRedirect(client, callback) || one(p, 'response_type') !== 'code' ||
      (resource !== null && resource !== cfg.resource) || p.getAll('resource').length > 1 || p.getAll('scope').length > 1 ||
      !state || state.length > 512 || !challengeFormat.test(challenge ?? '') ||
      one(p, 'code_challenge_method') !== 'S256' || !scope) return oauthError('invalid_request');
  const id = await db.request(clientId, callback, state, challenge, scope);
  return redirect(cfg.approval + '/rhea?' + new URLSearchParams({ mcp_request: id }) + '#mcp-review');
}

async function credentials(request, cfg, db, action) {
  if (!await db.rate(action + ':' + (request.headers.get('CF-Connecting-IP') ?? 'local'), 60)) {
    return oauthError('temporarily_unavailable', 429);
  }
  if (!formType.test(request.headers.get('Content-Type') ?? '')) return oauthError('invalid_request');
  let p;
  try { p = new URLSearchParams(await boundedText(request)); }
  catch { return oauthError('invalid_request'); }
  const clientId = one(p, 'client_id');
  const client = cfg.clients.get(clientId);
  const secret = one(p, 'client_secret');
  if (!client || p.getAll('client_secret').length > 1 || (client.secretHash && (!secret || secret.length > 512 ||
      await digest(secret) !== client.secretHash)) || (!client.secretHash && secret !== null)) {
    return oauthError('invalid_client', 401);
  }
  if (action === 'revoke') {
    await db.revokeToken(one(p, 'token'), clientId);
    return new Response(null, { status: 200, headers: safeHeaders });
  }
  const resource = one(p, 'resource');
  const requestedScope = p.has('scope') ? normalizeScope(one(p, 'scope'), client, cfg) : null;
  if (p.getAll('resource').length > 1 || (resource !== null && resource !== cfg.resource)) return oauthError('invalid_target');
  if (p.getAll('scope').length > 1 || (p.has('scope') && !requestedScope)) return oauthError('invalid_scope');
  const flow = one(p, 'grant_type');
  let token;
  if (flow === 'authorization_code') {
    const callback = one(p, 'redirect_uri'), verifier = one(p, 'code_verifier');
    if (!acceptsRedirect(client, callback) || !codeVerifier.test(verifier ?? '')) return oauthError('invalid_grant');
    token = await db.authorizationCode(one(p, 'code'), clientId, callback, await digest(verifier));
  } else if (flow === 'refresh_token') {
    token = await db.renew(one(p, 'refresh_token'), clientId, requestedScope);
  } else {
    return oauthError('unsupported_grant_type');
  }
  return token ? json(token, 200, { Pragma: 'no-cache' }) : oauthError('invalid_grant');
}

async function mcp(request, cfg, db, fetcher, env) {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigins.has(origin) && origin !== cfg.origin) return new Response(null, { status: 403, headers: safeHeaders });
  const auth = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get('Authorization') ?? '');
  const grant = await db.access(auth?.[1]);
  const challenge = (scope, error) => 'Bearer ' + (error ? 'error="' + error + '", ' : '') +
    'resource_metadata="' + cfg.origin + '/.well-known/oauth-protected-resource/mcp", scope="' + scope + '"';
  if (!grant) return json({ error: 'invalid_token' }, 401, {
    'WWW-Authenticate': challenge(cfg.names.scope.read, request.headers.has('Authorization') ? 'invalid_token' : null),
  });
  if (!await db.rate('mcp:' + grant.actor, 45)) {
    return json({ error: 'rate_limit' }, 429, { 'Retry-After': '60' });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...safeHeaders, Allow: 'POST' } });
  const version = request.headers.get('MCP-Protocol-Version');
  if (version && !versions.includes(version)) return rpcError(null, -32600, 'Unsupported MCP protocol version', 400);
  if (!jsonType.test(request.headers.get('Content-Type') ?? '')) return rpcError(null, -32600, 'Expected application/json', 415);
  let call;
  try { call = JSON.parse(await boundedText(request)); }
  catch { return rpcError(null, -32700, 'Invalid JSON', 400); }
  if (!call || Array.isArray(call) || call.jsonrpc !== '2.0' || typeof call.method !== 'string') {
    return rpcError(null, -32600, 'Invalid Request', 400);
  }
  if (!Object.hasOwn(call, 'id') && call.method.startsWith('notifications/')) {
    return new Response(null, { status: 202, headers: safeHeaders });
  }
  if (!safeId(call.id)) return rpcError(null, -32600, 'Invalid Request', 400);
  if (call.method === 'initialize') {
    const requested = call.params?.protocolVersion;
    if (typeof requested !== 'string') return rpcError(call.id, -32602, 'Invalid initialization');
    return rpc(call.id, { protocolVersion: versions.includes(requested) ? requested : versions[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'rhea', title: 'RHEA', version: '0.9.2' } });
  }
  if (call.method === 'ping') return rpc(call.id, {});
  const client = cfg.clients.get(grant.client);
  const canPropose = client.propose && hasScope(grant, cfg.names.scope.propose);
  const linkId = durableId(grant.google);
  const mayOrganize = Boolean(linkId && cfg.google && client.organize);
  const canOrganize = mayOrganize && hasScope(grant, cfg.names.scope.organize);
  const extension = externalRead(env, cfg, grant, fetcher);
  const scopedTools = canOrganize ? [...readTools, ...organizationTools] : canPropose ? [...readTools, ...writeTools] : readTools;
  const tools = [...scopedTools, ...(extension?.tools ?? [])];
  if (call.method === 'tools/list') return rpc(call.id, { tools: tools.map(item => ({ ...item, name: cfg.names.publicTool(item.name) })) });
  if (call.method !== 'tools/call') return rpcError(call.id, -32601, 'Method not found');
  const internalName = cfg.names.internalTool(call.params?.name);
  const tool = tools.find(tool => tool.name === internalName);
  const args = call.params?.arguments ?? {};
  if (!tool && admission(cfg).listed(grant.actor)) {
    const requiresOrganize = mayOrganize && organizationTools.some(item => item.name === internalName);
    const requiresPropose = client.propose && writeTools.some(item => item.name === internalName);
    const needed = requiresOrganize ? cfg.names.readOrganize : requiresPropose ? cfg.names.readPropose : null;
    if (needed) return json({ error: 'insufficient_scope' }, 403, { 'WWW-Authenticate': challenge(needed, 'insufficient_scope') });
  }
  if (!tool || !validate(tool, args)) return rpcError(call.id, -32602, 'Unknown tool or invalid arguments');
  const audit = { actor: await digest(cfg.secret + ':audit:' + grant.actor), client: grant.client, action: tool.name };
  await Promise.all([db.audit({ ...audit, result: 'started' }), db.activity(grant.id, timestamp())]);
  try {
    const external = extension?.tools.some(item => item.name === tool.name);
    const token = external ? null : linkId ? (await driveLinks(cfg, fetcher)?.session(grant.actor, grant.account, linkId))?.session?.token :
      await decryptGoogle(cfg.secret, grant.google, grant.actor, grant.account);
    if (!external && !token) throw new DriveError(401, 'Reconnect the Google Drive account.');
    const permit = async () => {
      const active = await db.access(auth[1]);
      if (!active || !hasScope(active, cfg.names.scope.organize)) throw new DriveError(403, 'The grant was revoked.');
    };
    const result = external ? await extension.call(tool.name, args) : tool.annotations.readOnlyHint ? await readTool(tool.name, args, token, fetcher) : canOrganize ?
      await organizeTool(tool.name, args, token, fetcher, permit) : await proposals(cfg).create(grant, tool.name, args, token, fetcher);
    const output = tool.annotations.readOnlyHint || canOrganize ? shield(result) : result;
    if (canOrganize && tool.name === 'rhea_connection_status') output.permissions.push('organize');
    if (!await db.access(auth[1])) throw new DriveError(403, 'The grant was revoked.');
    const serialized = JSON.stringify(output);
    if (new TextEncoder().encode(serialized).length > 48 * 1024) throw new Error('Response too large');
    await db.audit({ ...audit, result: output.state === 'PARTIAL' ? 'partially_completed' : 'succeeded' });
    return rpc(call.id, { structuredContent: output, content: [{ type: 'text', text: serialized }] });
  } catch (error) {
    const status = error?.status;
    const publicError = status === 401 ? 'Check the Google Drive connection in RHEA and reauthorize if requested.' :
      error?.code === 'drive_refresh_client' ? 'Google rejected the server OAuth client configuration. The administrator must check the Google client ID and secret on the gateway.' :
      error?.code === 'drive_refresh_request' ? 'Google rejected the Drive renewal request. The administrator must check the OAuth configuration.' :
      error?.code === 'drive_refresh_transport' ? 'The gateway could not reach Google to renew Drive access. Retry this request shortly.' :
      error?.code === 'drive_refresh_pending' || error?.code === 'drive_refresh_unavailable' ?
        'Google Drive renewal is temporarily unavailable. Retry this request shortly.' :
      status === 403 || status === 404 ? 'The resource is unavailable in the authorized Drive root.' :
      status === 409 ? 'Check for an ambiguous folder or conflicting name in the authorized Drive tree.' : 'RHEA could not complete the operation.';
    await db.audit({ ...audit, result: 'refused_or_failed' });
    return rpc(call.id, { isError: true, content: [{ type: 'text', text: publicError }] });
  }
}

export async function fetchGateway(request, env, fetcher = fetch) {
  const cfg = configuration(env);
  if (!cfg) return json({ error: 'service_unavailable' }, 503);
  const url = new URL(request.url);
  if (url.origin !== cfg.origin) return json({ error: 'not_found' }, 404);
  const db = storage(cfg);
  try {
    if (request.method === 'GET') {
      if (['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(url.pathname)) {
        return json(resourceMetadata(cfg));
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') return json(serverMetadata(cfg));
      if (url.pathname === '/authorize') return await authorize(request, url, cfg, db);
    }
    if (request.method === 'POST' && ['/token', '/revoke'].includes(url.pathname)) {
      return await credentials(request, cfg, db, url.pathname.slice(1));
    }
    if (url.pathname === '/mcp') return await mcp(request, cfg, db, fetcher, env);
    return json({ error: 'not_found' }, 404);
  } catch {
    return json({ error: 'service_unavailable' }, 503);
  }
}

export default {
  fetch(request, env) { return fetchGateway(request, env); },
  async scheduled(_event, env) { const cfg = configuration(env); if (cfg) await Promise.all([storage(cfg).cleanup(), proposals(cfg).cleanup()]); },
};
