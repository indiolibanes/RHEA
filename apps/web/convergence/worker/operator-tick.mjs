// Run on the authorized operator workstation from a directory with Wrangler installed.
// Read a one-use permit from stdin. No HTTP listener or D1 binding is opened here.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const require = createRequire(resolve('package.json'));
const { getPlatformProxy } = require('wrangler');
const permit = readFileSync(0, 'utf8').trim();
if (!/^[a-f0-9-]{36}$/.test(permit)) throw new Error('Expected one pilot permit on stdin.');
const proxy = await getPlatformProxy({ configPath: resolve('operator.json'), remoteBindings: true, persist: false });
try {
  const result = await proxy.env.PILOT.tick(permit);
  const units = await result.units;
  const d1 = await result.d1;
  console.log(JSON.stringify({ units, d1 }));
} finally {
  await proxy.dispose();
}
