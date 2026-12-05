import { DriveError } from '../drive-files.mjs';
import { mobileDrive } from '../mobile-drive.mjs';
import { imageCatalogAccess, imageCatalogDrive } from '../image-catalog-drive.mjs';

const readScope = 'https://www.googleapis.com/auth/drive.readonly';
const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{5,200}$' };
const page = { type: 'string', maxLength: 2048 };
const collection = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' };
const definition = (name, description, properties = {}, required = []) => ({
  name: 'rhea_' + name, description,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties, required, additionalProperties: false }, outputSchema: { type: 'object' },
});
const fullTools = [
  definition('full_drive_list', 'List a folder in the separately approved read-only Google account.', { folder_id: id, page }),
  definition('full_drive_search', 'Search file names in the separately approved read-only Google account.', { query: { type: 'string', minLength: 1, maxLength: 120 }, page }, ['query']),
];
const catalogTools = [
  definition('catalog_collections', 'List separately approved image catalog collections.'),
  definition('catalog_list', 'List metadata within a separately approved image catalog collection.', { collection, folder_id: id, page }, ['collection']),
];

// An additional protected approval, never inherited from workspace OAuth or an old grant.
export function externalReadPolicy(env,cfg,grant,now= Math.floor(Date.now()/1000)) {
  if(env.RHEA_MCP_EXTERNAL_READ!=='true'||env.RHEA_MCP_TENANT_ONLY==='true'||!cfg.policy?.configured||cfg.policy.mode!=='private'||!cfg.policy.owners.includes(grant.actor)||!grant.scope?.split(' ').includes(cfg.names.scope.read)) return null;
  try {
    const rows=JSON.parse(env.RHEA_MCP_EXTERNAL_READ_GRANTS);
    if(!Array.isArray(rows)||rows.length>50) return null;
    const matches=rows.filter(r=>r?.grantId===grant.id);
    if(matches.length!==1) return null;
    const r=matches[0];
    if(r.actor!==grant.actor||r.client!==grant.client||r.account!==grant.account||r.resource!==cfg.resource||r.scope!==grant.scope||!Number.isSafeInteger(r.expires)||r.expires<=now||r.expires>now+86400) return null;
    if(typeof r.fullDrive!=='boolean'||!Array.isArray(r.collections)||r.collections.length>20||new Set(r.collections).size!==r.collections.length||!r.collections.every(k=>typeof k==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(k))) return null;
    return {fullDrive:r.fullDrive,collections:r.collections,expires:r.expires};
  } catch {return null;}
}

export function driveReadFetch(fetcher,allowExchange=false) {
  return (url,options={})=>{
    const u=new URL(url);
    const method=String(options.method??'GET').toUpperCase();
    if(u.protocol==='https:'&&!u.username&&!u.password&&!u.hash&&u.origin==='https://www.googleapis.com'&&u.pathname.startsWith('/drive/v3/')&&method==='GET'&&!options.body)
      return fetcher(url,{...options,redirect:'manual'});
    if(allowExchange&&u.href==='https://oauth2.googleapis.com/token'&&method==='POST')
      return fetcher(url,{...options,redirect:'manual'});
    throw new Error('External read transport denied.');
  };
}

function readCredential(env, grant) {
  try {
    const rows = JSON.parse(env.RHEA_MCP_DRIVE_READ_CREDENTIALS);
    if (!Array.isArray(rows) || rows.length > 20) return null;
    const matches = rows.filter(row => row?.actor === grant.actor && row.account === grant.account);
    if (matches.length !== 1) return null;
    const c = matches[0];
    if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(c.clientId ?? '') ||
        c.clientId === env.RHEA_GOOGLE_CLIENT_ID || c.clientId === env.RHEA_FULL_DRIVE_CLIENT_ID ||
        typeof c.clientSecret !== 'string' || !c.clientSecret || /\s/.test(c.clientSecret) ||
        typeof c.refreshToken !== 'string' || !c.refreshToken || c.refreshToken.length > 4096 || /\s/.test(c.refreshToken)) return null;
    return c;
  } catch { return null; }
}

export async function readOnlyToken(c, account, fetcher) {
  const transport = driveReadFetch(fetcher, true);
  const response = await transport('https://oauth2.googleapis.com/token', {
    method: 'POST', signal: AbortSignal.timeout(12000),
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: c.clientId,
      client_secret: c.clientSecret, refresh_token: c.refreshToken, scope: readScope }),
  });
  if (!response.ok) throw new DriveError(401, 'Reconnect the separate read-only Drive account.');
  const token = await response.json();
  // Fail closed if Google omits or returns a broader scope.
  if (token.scope !== readScope || typeof token.access_token !== 'string' || !token.access_token ||
      token.access_token.length > 4096 || String(token.token_type).toLowerCase() !== 'bearer')
    throw new DriveError(403, 'Separate read-only consent is required.');
  const about = await transport('https://www.googleapis.com/drive/v3/about?fields=user(permissionId)', {
    headers: { Authorization: 'Bearer ' + token.access_token }, signal: AbortSignal.timeout(12000),
  });
  if (!about.ok || (await about.json()).user?.permissionId !== account)
    throw new DriveError(403, 'The approved Google account does not match.');
  return token.access_token;
}

export function externalRead(env, cfg, grant, fetcher = fetch) {
  const policy = externalReadPolicy(env, cfg, grant);
  if (!policy) return null;
  const credential = policy.fullDrive ? readCredential(env, grant) : null;
  const all = policy.collections.length ? imageCatalogAccess(env, grant.actor) ?? [] : [];
  const allowed = all.filter(c => policy.collections.includes(c.key));
  const tools = [...(credential ? fullTools : []), ...(allowed.length ? catalogTools : [])];
  const active = () => externalReadPolicy(env, cfg, grant);
  async function call(name, args) {
    if (!active() || !tools.some(t => t.name === name)) throw new DriveError(403, 'External read approval is unavailable.');
    let result;
    if (name === 'rhea_catalog_collections') {
      result = { collections: allowed.map(({ key, name }) => ({ key, name, mode: 'read' })) };
    } else if (name === 'rhea_catalog_list') {
      const c = allowed.find(x => x.key === args.collection);
      if (!c) throw new DriveError(404, 'Collection unavailable.');
      result = await imageCatalogDrive(env, { ...c, mode: 'read' }, all, driveReadFetch(fetcher, true)).listing(args.folder_id, args.page);
    } else {
      if (name === 'rhea_full_drive_search' && !args.query?.trim()) throw new DriveError(400, 'Search term required.');
      const token = await readOnlyToken(credential, grant.account, fetcher);
      const service = mobileDrive(token, driveReadFetch(fetcher));
      result = await service.children(name === 'rhea_full_drive_search' ?
        { search: args.query, page: args.page } : { folder: args.folder_id, page: args.page });
    }
    if (!active()) throw new DriveError(403, 'External read approval expired.');
    return result;
  }
  return { tools, call };
}
