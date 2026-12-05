import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyMirror } from '../scripts/verify-ui-mirror.mjs';

const web = resolve(import.meta.dirname, '..');
const mirror = target => execFileSync(process.execPath, ['scripts/mirror-ui.mjs', target, '--allow-dirty'], { cwd: web, encoding: 'utf8' });

test('mirror copies the interface, keeps host files and is verifiable without RHEA', () => {
  const host = mkdtempSync(join(tmpdir(), 'rhea-host-'));
  mkdirSync(join(host, 'src/rhea/mcp'), { recursive: true });
  const ownHost = "export const host = { api: '/api/relay' };\n";
  writeFileSync(join(host, 'src/rhea/host.mjs'), ownHost);
  writeFileSync(join(host, 'src/rhea/host-site.ts'), 'export const rheaPages = !isShare;\n');
  writeFileSync(join(host, 'src/rhea/mcp/worker.mjs'), '// host server module\n');
  mkdirSync(join(host, 'src/pages/rhea'), { recursive: true });
  writeFileSync(join(host, 'src/pages/rhea/old-page.astro'), 'old page\n');

  assert.match(mirror(host), /arquivos espelhados/);
  assert.equal(readFileSync(join(host, 'src/rhea/host.mjs'), 'utf8'), ownHost, 'host.mjs stays the host\'s');
  assert.ok(existsSync(join(host, 'src/rhea/mcp/worker.mjs')));
  assert.equal(readFileSync(join(host, 'src/rhea/host-site.ts'), 'utf8'), 'export const rheaPages = !isShare;\n');
  assert.ok(!existsSync(join(host, 'src/rhea/access-gate.mjs')), 'server modules are not mirrored');
  assert.equal(readFileSync(join(host, 'src/rhea/library/library-flow.mjs'), 'utf8'), readFileSync(join(web, 'src/rhea/library/library-flow.mjs'), 'utf8'));
  assert.ok(existsSync(join(host, 'public/rhea-ui/settings.js')) && existsSync(join(host, 'tests/rhea-library-flow-smoke.py')));
  assert.ok(existsSync(join(host, 'scripts/verify-rhea-mirror.mjs')));

  // A file left from the host's old layout is reported until removed.
  assert.deepEqual(verifyMirror(host), ['src/pages/rhea/old-page.astro não veio da RHEA nem é do host.']);
  const run = spawnSync(process.execPath, ['scripts/verify-rhea-mirror.mjs'], { cwd: host, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /old-page\.astro/);
});

test('verification fails on an edit made in the host and passes after mirroring again', () => {
  const host = mkdtempSync(join(tmpdir(), 'rhea-host-'));
  mkdirSync(join(host, 'src/rhea'), { recursive: true });
  writeFileSync(join(host, 'src/rhea/host.mjs'), "export const host = {};\n");
  writeFileSync(join(host, 'src/rhea/host-site.ts'), "export const rheaPages = true;\n");
  mirror(host);
  assert.deepEqual(verifyMirror(host), []);

  writeFileSync(join(host, 'src/rhea/ui.css'), '/* edited in the host */\n');
  assert.deepEqual(verifyMirror(host), ['src/rhea/ui.css foi alterado fora da RHEA.']);
  mirror(host);
  assert.deepEqual(verifyMirror(host), []);

  // A file mirrored before and later removed from RHEA is deleted on the next mirror.
  const stamp = JSON.parse(readFileSync(join(host, 'rhea-mirror.json'), 'utf8'));
  writeFileSync(join(host, 'src/rhea/gone.mjs'), 'export {};\n');
  stamp.files['src/rhea/gone.mjs'] = 'x';
  writeFileSync(join(host, 'rhea-mirror.json'), JSON.stringify(stamp));
  mirror(host);
  assert.ok(!existsSync(join(host, 'src/rhea/gone.mjs')));
  assert.deepEqual(verifyMirror(host), []);
});

test('the interface reaches the API only through host.mjs', () => {
  const offenders = execFileSync('grep', ['-rlE', "'/api/(rhea|relay)|X-(Rhea|Relay)-(Account|Reservation|Upload)'", 'src/rhea', 'src/pages/rhea'], { cwd: web, encoding: 'utf8' }).trim().split('\n')
    .filter(path => !/^src\/rhea\/(host\.mjs|access-gate\.mjs|deployment\.mjs|drive-files\.mjs|mcp\/)/.test(path));
  assert.deepEqual(offenders, []);
});

test('the RHEA-side audit catches stamps that the host verifier accepts', async () => {
  const { auditHostMirror } = await import('../scripts/audit-host-mirror.mjs');
  const host = mkdtempSync(join(tmpdir(), 'rhea-host-'));
  mkdirSync(join(host, 'src/rhea'), { recursive: true });
  writeFileSync(join(host, 'src/rhea/host.mjs'), "export const host = {};\n");
  writeFileSync(join(host, 'src/rhea/host-site.ts'), "export const rheaPages = true;\n");
  mirror(host);
  assert.deepEqual(auditHostMirror(host), []);

  // A file the stamp never listed (and the host never received), and a version copied from elsewhere with its
  // hash written into the stamp: the host's own check is satisfied by both.
  const stampPath = join(host, 'rhea-mirror.json');
  const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  delete stamp.files['src/rhea/library/collection.mjs'];
  execFileSync('rm', [join(host, 'src/rhea/library/collection.mjs')]);
  writeFileSync(join(host, 'src/rhea/ui.css'), '/* from a pull request branch */\n');
  stamp.files['src/rhea/ui.css'] = execFileSync('sha256sum', [join(host, 'src/rhea/ui.css')], { encoding: 'utf8' }).split(' ')[0];
  stamp.files['src/rhea/branch-only.mjs'] = execFileSync('sha256sum', [join(host, 'src/rhea/host.mjs')], { encoding: 'utf8' }).split(' ')[0];
  execFileSync('cp', [join(host, 'src/rhea/host.mjs'), join(host, 'src/rhea/branch-only.mjs')]);
  writeFileSync(stampPath, JSON.stringify(stamp));
  assert.deepEqual(verifyMirror(host), []);
  const commit = stamp.commit.slice(0, 7);
  assert.deepEqual(auditHostMirror(host).sort(), [
    'src/rhea/branch-only.mjs não existe na RHEA@' + commit + '.',
    'src/rhea/library/collection.mjs existe na RHEA@' + commit + ' e nunca foi espelhado.',
    'src/rhea/ui.css não corresponde à RHEA@' + commit + '.',
  ]);
  mirror(host);
  assert.deepEqual(auditHostMirror(host), []);
});
