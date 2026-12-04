import test from 'node:test';
import assert from 'node:assert/strict';
import { externalReadPolicy, driveReadFetch, readOnlyToken, externalRead } from '../src/rhea/mcp/external-read.mjs';

const now = 1000;
const grant = { id: 'grant-fixture', actor: 'owner-fixture', client: 'client-fixture', account: 'account-fixture', scope: 'rhea:read', resource: 'https://fixture.invalid/mcp' };
const cfg = { resource: grant.resource, policy: { configured: true, mode: 'private', owners: [grant.actor] }, names: { scope: { read: 'rhea:read' } } };
const record = { grantId: grant.id, actor: grant.actor, client: grant.client, account: grant.account, resource: cfg.resource, scope: grant.scope, expires: now + 60, fullDrive: true, collections: ['pixiv'] };
const env = { RHEA_MCP_EXTERNAL_READ: 'true', RHEA_MCP_EXTERNAL_READ_GRANTS: JSON.stringify([record]) };
test('external approvals fail closed for old grants, other accounts, clients, owners, scopes and expiry', () => {
  assert.deepEqual(externalReadPolicy(env, cfg, grant, now), { fullDrive: true, collections: ['pixiv'], expires: 1060 });
  for (const field of ['id','actor','client','account','scope']) assert.equal(externalReadPolicy(env,cfg,{...grant,[field]:'other'},now),null);
  assert.equal(externalReadPolicy(env,cfg,grant,1060),null);
  assert.equal(externalReadPolicy({},cfg,grant,now),null);
  assert.equal(externalReadPolicy({...env,RHEA_MCP_TENANT_ONLY:'true'},cfg,grant,now),null);
  assert.equal(externalReadPolicy(env,{...cfg,policy:{...cfg.policy,owners:[]}},grant,now),null);
  assert.equal(externalReadPolicy({...env,RHEA_MCP_EXTERNAL_READ_GRANTS:JSON.stringify([record,record])},cfg,grant,now),null);
  assert.equal(externalRead({},cfg,grant),null);
});
test('transport only sends GETs to Drive and optional POST to exact token endpoint', async () => {
  const calls = [];
  const transport = driveReadFetch((url, opts) => { calls.push([url,opts]); return 'ok'; });
  assert.equal(transport('https://www.googleapis.com/drive/v3/files'), 'ok');
  assert.throws(()=>transport('https://www.googleapis.com/drive/v3/files',{method:'PATCH'}));
  assert.throws(()=>transport('https://evil.invalid/drive/v3/files'));
  assert.throws(()=>transport('https://oauth2.googleapis.com/token',{method:'POST'}));
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].redirect,'manual');
});
test('separate credential rejects a broad or absent Google scope and a mismatched account', async () => {
  const c = {clientId:'fixture',clientSecret:'synthetic',refreshToken:'synthetic'};
  const make = (scope,account) => async url => Response.json(url.includes('/token') ?
    {scope,access_token:'fixture-token',token_type:'Bearer'} : {user:{permissionId:account}});
  const scope = 'https://www.googleapis.com/auth/drive.readonly';
  assert.equal(await readOnlyToken(c,grant.account,make(scope,grant.account)),'fixture-token');
  await assert.rejects(readOnlyToken(c,grant.account,make('https://www.googleapis.com/auth/drive',grant.account)),{status:403});
  await assert.rejects(readOnlyToken(c,grant.account,make(undefined,grant.account)),{status:403});
  await assert.rejects(readOnlyToken(c,grant.account,make(scope,'other')),{status:403});
});
