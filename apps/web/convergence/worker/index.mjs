// rhea-convergence-importer: the Cloudflare side of ingestion. It owns the D1 binding, pulls evidence from the
// reader's Secure Evidence Gateway, and runs bounded units of the existing importer. Not deployed.
//
// - scheduled(): runs only when RHEA_CONVERGENCE_SCHEDULE is "enabled" (it is not, and no Cron Trigger is
//   configured). Each run discovers new evidence for approved scopes and runs a few units within the budget.
// - fetch(): answers 404. Owner controls and the read view need their own reviewed, Access-protected route.
import { evidenceGatewayClient } from '../gateway-client.mjs';
import { ingestionEngine, defaultDailyRows } from '../ingestion.mjs';

export function engineFromEnv(env, { fetcher = fetch, now = Date.now, onlyScope = null, onlyOperation = null, onlyRun = null } = {}) {
  const db = env.RHEA_COLLECTION_INDEX_DB;
  if (!db) throw new Error('RHEA_COLLECTION_INDEX_DB is not bound.');
  if (!env.RHEA_CONVERGENCE_OWNER || !env.RHEA_EVIDENCE_ACCESS_CLIENT_ID || !env.RHEA_EVIDENCE_ACCESS_CLIENT_SECRET) {
    throw new Error('Missing importer identity or service authentication.');
  }
  const gateway = evidenceGatewayClient({ origin: env.RHEA_EVIDENCE_GATEWAY_ORIGIN, key: env.RHEA_EVIDENCE_GATEWAY_KEY,
    owner: env.RHEA_CONVERGENCE_OWNER, accessClientId: env.RHEA_EVIDENCE_ACCESS_CLIENT_ID, accessClientSecret: env.RHEA_EVIDENCE_ACCESS_CLIENT_SECRET },
  { fetcher, now, log: entry => console.log('[convergence] gateway', JSON.stringify(entry)) });
  const dailyRows = Number(env.RHEA_CONVERGENCE_DAILY_ROWS ?? defaultDailyRows);
  return ingestionEngine({ db, gateway, now, dailyRows, onlyScope, onlyOperation, onlyRun, databaseClock: true, owner: env.RHEA_CONVERGENCE_OWNER, log: entry => console.log('[convergence]', JSON.stringify(entry)) });
}

export default {
  async scheduled(_event, env, ctx) {
    if (env.RHEA_CONVERGENCE_SCHEDULE !== 'enabled') return;
    const engine = engineFromEnv(env);
    // Everything the run does is persisted unit by unit; nothing relies on waitUntil completing.
    void ctx;
    try {
      await engine.discover();
    } catch (error) {
      console.log('[convergence] discovery deferred', JSON.stringify({ reason: error?.code ?? 'error' }));
    }
    const done = await engine.tick({ maxUnits: Number(env.RHEA_CONVERGENCE_UNITS ?? 5) });
    console.log('[convergence] tick', JSON.stringify({ units: done.length }));
  },
  async fetch() {
    return new Response(null, { status: 404 });
  },
};
