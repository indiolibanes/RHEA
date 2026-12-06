// Private Worker RPC only. A separate account operator issues a short-lived single-use permit in the pilot DB.
import { engineFromEnv } from './index.mjs';

export async function pilotTick(env, permit, { engine = engineFromEnv, now = Date.now } = {}) {
  if (env.RHEA_CONVERGENCE_PILOT !== 'enabled' || env.RHEA_CONVERGENCE_SCHEDULE !== 'disabled' || !Number.isSafeInteger(Number(env.RHEA_CONVERGENCE_DAILY_ROWS)) ||
      Number(env.RHEA_CONVERGENCE_DAILY_ROWS) > 50_000 || Number(env.RHEA_CONVERGENCE_DAILY_ROWS) < 4000 ||
      !env.RHEA_CONVERGENCE_OWNER || !/^[0-9a-f-]{36}$/.test(permit)) throw new Error('Pilot disabled or invalid permit.');
  const db = env.RHEA_COLLECTION_INDEX_DB;
  const row = await db.prepare(`UPDATE pilot_permit SET consumed_at = ?, outcome = 'claimed'
    WHERE permit_id = ? AND consumed_at IS NULL AND expires_at > ? AND expires_at <= ?
    AND operator = ? AND EXISTS (SELECT 1 FROM approved_scope a WHERE a.scope_key = pilot_permit.scope_key
      AND a.approved_by = pilot_permit.operator AND a.revoked_at IS NULL)
    AND scope_key LIKE 'publications:primary:%' RETURNING scope_key, operation_id, run_key`)
    .bind(now(), permit, now(), now() + 900_000, env.RHEA_CONVERGENCE_OWNER).first();
  if (!row) throw new Error('Permit unavailable.');
  const runner = engine(env, { onlyScope: row.scope_key, onlyOperation: row.operation_id, onlyRun: row.run_key });
  await runner.discover();
  const done = await runner.tick({ maxUnits: 1 });
  await db.prepare("UPDATE pilot_permit SET outcome = ? WHERE permit_id = ?")
    .bind(done.length ? 'tick_finished' : 'idle', permit).run();
  return { units: done.length };
}
