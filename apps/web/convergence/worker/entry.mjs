import { WorkerEntrypoint } from 'cloudflare:workers';
import { pilotTick } from './pilot.mjs';
export { default } from './index.mjs';

export class PilotOperator extends WorkerEntrypoint {
  tick(permit) {
    return pilotTick(this.env, permit);
  }
}
