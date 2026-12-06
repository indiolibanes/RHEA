import { WorkerEntrypoint } from 'cloudflare:workers';
import { meteredDb } from '../ingestion.mjs';
import { pilotTick } from './pilot.mjs';
export { default } from './index.mjs';

export class PilotOperator extends WorkerEntrypoint {
  async tick(permit) {
    // The budget ledger measures importer work. This outer meter also sees the pilot's control statements.
    const { db, totals } = meteredDb(this.env.RHEA_COLLECTION_INDEX_DB);
    try {
      const result = await pilotTick({ ...this.env, RHEA_COLLECTION_INDEX_DB: db }, permit);
      return { ...result, d1: totals };
    } finally {
      // Retain the provider metadata already received even when a tick cannot return its result.
      if (totals.statements) console.log('[convergence] pilot D1', JSON.stringify(totals));
    }
  }
}
