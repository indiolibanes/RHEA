import { digest, random, secretValue, timestamp, validSubject } from './security.mjs';

export const intentLifetime = 600;

export function admission(cfg) {
  const { policy } = cfg;
  const isRead = scope => scope === cfg.names.scope.read;
  const stmt = (sql, ...args) => cfg.db.prepare(sql).bind(...args);
  const owner = actor => policy.owners.includes(actor);
  const listed = actor => owner(actor) || policy.allowed.includes(actor);
  const eligible = actor => policy.configured && validSubject(actor);
  const inviteOnly = actor => eligible(actor) && !listed(actor) && policy.mode === 'invite' && Boolean(cfg.google);
  const invited = (actor, client) => stmt(`SELECT 1 FROM rhea_mcp_invites
    WHERE actor=? AND client=? AND used IS NOT NULL AND revoked IS NULL`, actor, client).first();

  async function permits(actor, client, scope = cfg.names.scope.read, link) {
    if (!eligible(actor) || !cfg.clients.has(client)) return false;
    if (listed(actor)) return true;
    if (!cfg.google || !isRead(scope) || link === false) return false;
    return policy.mode === 'multi-user' || (inviteOnly(actor) && Boolean(await invited(actor, client)));
  }

  async function start(actor, client, label) {
    if (!await permits(actor, client) ||
        label != null && (typeof label !== 'string' || label.length > 60 || /[\p{Cc}\p{Cf}]/u.test(label))) return null;
    const nonce = random(), now = timestamp();
    await stmt(`INSERT INTO rhea_mcp_intents(actor,client,hash,created,expires,label) VALUES(?,?,?,?,?,?)
      ON CONFLICT(actor) DO UPDATE SET client=excluded.client,hash=excluded.hash,created=excluded.created,
      expires=excluded.expires,label=excluded.label`, actor, client, await digest(nonce), Date.now(), now + intentLifetime,
    label?.trim() || null).run();
    return nonce;
  }

  async function createInvite(actor, subject, client) {
    if (!owner(actor) || !inviteOnly(subject) || !cfg.clients.has(client)) return null;
    const code = random();
    const expires = timestamp() + 86400;
    await stmt('INSERT INTO rhea_mcp_invites(hash,actor,client,expires) VALUES(?,?,?,?)',
      await digest(code), subject, client, expires).run();
    return { code, expires };
  }

  async function redeemInvite(actor, code) {
    if (!inviteOnly(actor) || !secretValue(code)) return false;
    const time = timestamp();
    const row = await stmt('SELECT client FROM rhea_mcp_invites WHERE hash=? AND actor=?', await digest(code), actor).first();
    if (!row || !cfg.clients.has(row.client)) return false;
    const accepted = await stmt(`UPDATE rhea_mcp_invites SET used=? WHERE hash=? AND actor=? AND expires>?
      AND used IS NULL AND revoked IS NULL AND NOT EXISTS(SELECT 1 FROM rhea_mcp_invites i
        WHERE i.actor=? AND i.client=? AND i.used IS NOT NULL AND i.revoked IS NULL) RETURNING client`,
    time, await digest(code), actor, time, actor, row.client).first();
    return Boolean(accepted);
  }

  async function revokeInvite(actor, subject, client) {
    if (!owner(actor) || !validSubject(subject) || typeof client !== 'string' || client.length > 240 || listed(subject)) return false;
    const time = timestamp();
    const results = await cfg.db.batch([
      stmt('UPDATE rhea_mcp_invites SET revoked=? WHERE actor=? AND client=? AND revoked IS NULL', time, subject, client),
      stmt('UPDATE oauth_grants SET revoked=? WHERE actor=? AND client=? AND revoked IS NULL', time, subject, client),
      stmt('DELETE FROM oauth_requests WHERE actor=? AND client=?', subject, client),
      stmt('DELETE FROM rhea_mcp_intents WHERE actor=? AND client=?', subject, client),
    ]);
    return results[0].meta.changes > 0;
  }

  async function invites(actor) {
    if (!owner(actor) || policy.mode !== 'invite') return [];
    const { results } = await stmt(`SELECT DISTINCT actor,client,(used IS NOT NULL) AS accepted FROM rhea_mcp_invites
      WHERE revoked IS NULL AND (used IS NOT NULL OR expires>?) LIMIT 100`, timestamp()).all();
    return results;
  }

  return { owner, listed, permits, start, createInvite, redeemInvite, revokeInvite, invites };
}
