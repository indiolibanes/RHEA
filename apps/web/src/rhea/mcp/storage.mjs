import { admission, intentLifetime } from './admission.mjs';
import { durableExpiry, durableId, durableMarker } from './drive-link.mjs';
import { digest, encryptGoogle, proofDigest, random, secretValue, timestamp } from './security.mjs';

const accessLifetime = 300;
const refreshRetryWindow = 15;

// Distinct from subject-specific audit keys. Instance events contain no grant or subject identifier.
export const instanceAudit = config => digest(config.secret + ':instance-audit:' + config.resource);

export function storage(config) {
  const policy = admission(config);
  const statement = (sql, ...args) => config.db.prepare(sql).bind(...args);
  const first = (sql, ...args) => statement(sql, ...args).first();
  const run = (sql, ...args) => statement(sql, ...args).run();
  const all = async (sql, ...args) => (await statement(sql, ...args).all()).results;

  async function rate(key, limit, seconds = 60) {
    const time = timestamp();
    const period = Math.floor(time / seconds);
    const row = await first(`INSERT INTO rhea_rate(key, expires, hits) VALUES(?, ?, 1)
      ON CONFLICT(key) DO UPDATE SET hits = hits + 1 RETURNING hits`, await digest(config.secret + ':' + key + ':' + period), (period + 2) * seconds);
    return row?.hits <= limit;
  }

  async function request(client, redirect, state, challenge, scope) {
    const id = random();
    await run('INSERT INTO oauth_requests(id,client,redirect,state,challenge,scope,expires,resource,created_ms) VALUES(?,?,?,?,?,?,?,?,?)',
      id, client, redirect, state, challenge, scope, timestamp() + intentLifetime, config.resource, Date.now());
    return id;
  }

  const activeIntent = `EXISTS (SELECT 1 FROM rhea_mcp_intents i WHERE i.actor=? AND i.hash=? AND i.expires>?
    AND i.client=oauth_requests.client AND i.created<=oauth_requests.created_ms)`;

  async function pending(id, actor, nonce) {
    if (!secretValue(id) || !secretValue(nonce)) return null;
    const hash = await digest(nonce), time = timestamp();
    return first(`SELECT id,client,scope,redirect,(SELECT label FROM rhea_mcp_intents WHERE hash=?) AS label
      FROM oauth_requests WHERE id=? AND resource=? AND code IS NULL AND expires>? AND ${activeIntent}
      AND NOT EXISTS (SELECT 1 FROM oauth_requests WHERE intent=?)`,
    hash, id, config.resource, time, actor, hash, time, hash);
  }

  async function approve(id, actor, session, accepted, scope, nonce) {
    if (!secretValue(id) || !secretValue(nonce)) return null;
    const code = random(), hash = await digest(nonce);
    const time = timestamp();
    const durable = accepted && Boolean(session.linkId);
    const encrypted = !accepted ? null : durable ? durableMarker(session.linkId) :
      await encryptGoogle(config.secret, session.token, actor, session.account, id);
    const result = await first(`UPDATE oauth_requests SET actor=?,account=?,google=?,google_expires=?,code=?,expires=?,scope=?,intent=?
      WHERE id=? AND resource=? AND code IS NULL AND expires>? AND ${activeIntent}
      AND NOT EXISTS (SELECT 1 FROM oauth_requests WHERE intent=?) RETURNING redirect,state,client`,
      actor, accepted ? session.account : null, encrypted, !accepted ? null : durable ? durableExpiry() : session.exp,
      await digest(code), time + 90, scope, hash, id, config.resource, time, actor, hash, time, hash);
    if (!result) return null;
    const callback = new URL(result.redirect);
    callback.searchParams.set('state', result.state);
    callback.searchParams.set('iss', config.origin);
    if (accepted) callback.searchParams.set('code', code);
    else callback.searchParams.set('error', 'access_denied');
    return { callback: callback.href, client: result.client };
  }

  const matchingLink = grant => first(`SELECT link_id FROM rhea_drive_links l WHERE actor=? AND account=? AND link_id=?
    AND sealed IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rhea_drive_links other
      WHERE other.account=l.account AND other.actor<>l.actor AND other.sealed IS NOT NULL)`,
  grant.actor, grant.account, durableId(grant.google));
  async function validLink(grant) {
    if (!durableId(grant.google)) return true;
    if (config.persistent && !config.google) throw new Error('Persistent Drive configuration is incomplete');
    return Boolean(config.google && await matchingLink(grant));
  }

  async function allowedGrant(grant) {
    const { scope } = grant;
    const client = config.clients.get(grant.client);
    return config.names.validScope(scope) &&
      (scope !== config.names.readPropose || client?.propose) &&
      (scope !== config.names.readOrganize || client?.organize) &&
      await policy.permits(grant.actor, grant.client, scope, Boolean(durableId(grant.google))) && await validLink(grant);
  }

  function tokenResponse(access, refresh, expiry, scope) {
    return { access_token: access, token_type: 'Bearer', expires_in: Math.max(1, expiry - timestamp()),
      refresh_token: refresh, scope };
  }

  async function authorizationCode(code, client, redirect, challenge) {
    if (!secretValue(code)) return null;
    const time = timestamp(), hash = await digest(code);
    const grant = await first(`SELECT r.*, i.label FROM oauth_requests r JOIN rhea_mcp_intents i ON i.hash=r.intent AND i.actor=r.actor
      WHERE r.code=? AND r.client=? AND r.redirect=? AND r.challenge=? AND r.resource=? AND r.expires>?
      AND r.google_expires>? AND r.consumed IS NULL`, hash, client, redirect, challenge, config.resource, time, time);
    if (!grant?.google || !await allowedGrant(grant)) return null;
    const id = random(), access = random(), refresh = random();
    const expiry = Math.min(time + accessLifetime, grant.google_expires);
    const results = await config.db.batch([
      statement(`INSERT INTO oauth_grants(id,actor,account,client,resource,scope,google,expires,label)
        SELECT ?,actor,account,client,resource,scope,google,google_expires,?
        FROM oauth_requests WHERE id=? AND consumed IS NULL AND expires>? AND google_expires>?
        AND EXISTS (SELECT 1 FROM rhea_mcp_intents WHERE hash=oauth_requests.intent AND actor=oauth_requests.actor AND expires>?)
        AND (SELECT count(*) FROM oauth_grants g WHERE g.actor=oauth_requests.actor AND g.revoked IS NULL AND g.expires>?) < 50`,
      id, grant.label, grant.id, time, time, time, time),
      statement("INSERT INTO oauth_tokens(hash,grant_id,kind,expires) SELECT ?,id,'access',? FROM oauth_grants WHERE id=?",
        await digest(access), expiry, id),
      statement("INSERT INTO oauth_tokens(hash,grant_id,kind,expires) SELECT ?,id,'refresh',expires FROM oauth_grants WHERE id=?",
        await digest(refresh), id),
      statement(`INSERT INTO rhea_audit(id,actor,client,action,result,created)
        SELECT ?,?,'','oauth_grant_issued','succeeded',? FROM oauth_grants WHERE id=?`,
        random(), await instanceAudit(config), time, id),
      statement('UPDATE oauth_requests SET consumed=?,google=NULL WHERE id=? AND EXISTS (SELECT 1 FROM oauth_grants WHERE id=?)',
        time, grant.id, id),
      statement('DELETE FROM rhea_mcp_intents WHERE hash=? AND EXISTS (SELECT 1 FROM oauth_grants WHERE id=?)', grant.intent, id),
    ]);
    return results[0].meta.changes ? tokenResponse(access, refresh, expiry, grant.scope) : null;
  }

  const grantBy = (hash, kind) => first(`SELECT g.*, t.consumed, t.expires AS token_expires, t.scope AS token_scope
    FROM oauth_tokens t JOIN oauth_grants g ON t.grant_id=g.id WHERE t.hash=? AND t.kind=? AND g.resource=?`,
    hash, kind, config.resource);

  async function renew(token, client, requestedScope) {
    if (!secretValue(token)) return null;
    const hash = await digest(token);
    let grant = await grantBy(hash, 'refresh');
    const time = timestamp();
    if (!grant || grant.client !== client || grant.revoked != null || grant.expires <= time || grant.token_expires <= time ||
        !await allowedGrant(grant)) return null;
    const currentScope = grant.token_scope ?? grant.scope;
    if (!config.names.withinScope(currentScope, grant.scope) ||
        requestedScope && !config.names.withinScope(requestedScope, currentScope)) return null;
    const accessScope = requestedScope ?? currentScope;
    const rotation = kind => proofDigest(config.secret, JSON.stringify(['rhea-refresh-rotation', kind, config.resource, client, grant.id, token]));
    // A short retry window can reproduce the same pair without storing bearer credentials.
    const [access, refresh] = await Promise.all([rotation('access'), rotation('refresh')]);
    const [accessHash, refreshHash] = await Promise.all([digest(access), digest(refresh)]);
    if (grant.consumed == null) {
      const expiry = Math.min(time + accessLifetime, grant.expires);
      const eligible = `FROM oauth_tokens t JOIN oauth_grants g ON t.grant_id=g.id
        WHERE t.hash=? AND t.grant_id=? AND t.consumed IS NULL AND t.expires>? AND g.revoked IS NULL`;
      const filter = [hash, grant.id, time];
      const scoped = accessScope !== grant.scope;
      // D1 runs the batch as one transaction. Insert before marking the source consumed so only
      // the winning transaction creates credentials, even when requests have identical timestamps.
      const results = await config.db.batch([
        statement(`INSERT INTO oauth_tokens(hash,grant_id,kind,expires${scoped ? ',scope' : ''})
          SELECT ?,t.grant_id,'access',?${scoped ? ',?' : ''} ${eligible}`,
        accessHash, expiry, ...(scoped ? [accessScope] : []), ...filter),
        statement(`INSERT INTO oauth_tokens(hash,grant_id,kind,expires,scope) SELECT ?,t.grant_id,'refresh',g.expires,? ${eligible}`,
          refreshHash, scoped ? accessScope : null, ...filter),
        statement(`UPDATE oauth_tokens SET consumed=? WHERE hash IN (SELECT t.hash ${eligible})`, time, ...filter),
      ]);
      if (results[2].meta.changes === 1) return tokenResponse(access, refresh, expiry, accessScope);
      grant = await grantBy(hash, 'refresh');
    }
    if (!grant || grant.revoked != null || grant.consumed == null) return null;
    if (timestamp() - grant.consumed >= refreshRetryWindow) {
      const revoked = await run('UPDATE oauth_grants SET revoked=? WHERE id=? AND revoked IS NULL', time, grant.id);
      if (revoked.meta.changes) await audit({ actor: await digest(config.secret + ':audit:' + grant.actor),
        client: grant.client, action: 'oauth_refresh_replay', result: 'revoked' });
      return null;
    }
    const [issuedAccess, issuedRefresh] = await Promise.all([grantBy(accessHash, 'access'), grantBy(refreshHash, 'refresh')]);
    if (issuedAccess?.id !== grant.id || issuedRefresh?.id !== grant.id || issuedAccess.revoked != null ||
        issuedRefresh.consumed != null || (issuedAccess.token_scope ?? issuedAccess.scope) !== accessScope ||
        issuedAccess.token_expires <= timestamp() || !await validLink(issuedAccess)) return null;
    return tokenResponse(access, refresh, issuedAccess.token_expires, accessScope);
  }

  async function access(token) {
    if (!secretValue(token)) return null;
    const grant = await grantBy(await digest(token), 'access');
    const time = timestamp();
    if (!grant || grant.revoked != null || grant.resource !== config.resource || grant.expires <= time ||
        grant.token_expires <= time || !config.clients.has(grant.client) || !grant.actor || !grant.account) return null;
    const effectiveScope = grant.token_scope ?? grant.scope;
    if (!config.names.withinScope(effectiveScope, grant.scope) || !await allowedGrant(grant)) return null;
    return { ...grant, scope: effectiveScope };
  }

  async function revokeToken(token, client) {
    if (!secretValue(token)) return;
    await run(`UPDATE oauth_grants SET revoked=? WHERE client=? AND revoked IS NULL AND id IN
      (SELECT grant_id FROM oauth_tokens WHERE hash=?)`, timestamp(), client, await digest(token));
  }

  async function disconnectActor(actor) {
    await config.db.batch([
      statement('UPDATE oauth_grants SET revoked=? WHERE actor=? AND revoked IS NULL', timestamp(), actor),
      statement('DELETE FROM oauth_requests WHERE actor=?', actor),
      statement('DELETE FROM rhea_mcp_intents WHERE actor=?', actor),
    ]);
  }

  async function revokeAll() {
    await config.db.batch([
      statement('UPDATE oauth_grants SET revoked=? WHERE revoked IS NULL', timestamp()),
      statement('DELETE FROM oauth_requests'),
      statement('DELETE FROM rhea_mcp_intents'),
    ]);
  }

  function revokeActor(id, actor) {
    if (!secretValue(id)) return null;
    return first('UPDATE oauth_grants SET revoked=? WHERE id=? AND actor=? AND revoked IS NULL RETURNING client',
      timestamp(), id, actor);
  }

  async function grants(actor) {
    const rows = await all(`SELECT id,actor,account,client,scope,expires,google,label,last_activity FROM oauth_grants
      WHERE actor=? AND resource=? AND revoked IS NULL AND expires>? ORDER BY last_activity DESC,id`, actor, config.resource, timestamp());
    return Promise.all(rows.map(async grant => ({ ...grant, active: await allowedGrant(grant) })));
  }

  async function grantActive(id, actor, account, scope) {
    const row = await first(`SELECT * FROM oauth_grants WHERE id=? AND actor=? AND account=? AND resource=?
      AND revoked IS NULL AND expires>?`, id, actor, account, config.resource, timestamp());
    return Boolean(row && row.scope.split(' ').includes(scope) && await allowedGrant(row));
  }

  const activity = (id, time) => run('UPDATE oauth_grants SET last_activity=? WHERE id=?', time, id);
  const events = actor => all('SELECT client,action,result,created FROM rhea_audit WHERE actor=? ORDER BY created DESC LIMIT 20', actor);

  function audit({ actor = null, client, action, result }) {
    return run('INSERT INTO rhea_audit(id,actor,client,action,result,created) VALUES(?,?,?,?,?,?)',
      random(), actor, client, action, result, timestamp());
  }

  async function cleanup() {
    const time = timestamp();
    await config.db.batch([
      statement(`DELETE FROM oauth_requests WHERE expires < ? AND NOT EXISTS
        (SELECT 1 FROM rhea_mcp_intents WHERE hash=oauth_requests.intent AND expires>?)`, time, time),
      statement('DELETE FROM rhea_mcp_intents WHERE expires < ?', time),
      statement('DELETE FROM rhea_mcp_invites WHERE revoked IS NOT NULL OR (used IS NULL AND expires < ?)', time),
      statement('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE expires < ? OR revoked IS NOT NULL)', time),
      statement('DELETE FROM oauth_grants WHERE expires < ? OR revoked IS NOT NULL', time),
      statement(`DELETE FROM oauth_tokens WHERE (kind='access' AND expires < ?) OR (kind='refresh' AND consumed < ?)`,
        time, time - 30 * 86_400),
      statement('DELETE FROM rhea_rate WHERE expires < ?', time),
      statement('DELETE FROM rhea_audit WHERE created < ?', time - 30 * 86_400),
    ]);
  }

  return { rate, request, pending, approve, authorizationCode, renew, access, revokeToken, revokeActor, disconnectActor, revokeAll, grants, grantActive, activity, events, audit, cleanup };
}
