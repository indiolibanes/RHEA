#!/usr/bin/env node
// Audits a host mirror from the RHEA side:
//
//   node scripts/audit-host-mirror.mjs <host app directory>
//
// The host's own verifier (verify-rhea-mirror.mjs) only compares the host with its stamp. A stamp assembled by hand
// or merged from pull request branches can therefore pass while it names one commit and serves files from others,
// or leaves RHEA files out. This audit reads the commit named in the host's rhea-mirror.json from the RHEA history
// and reports every mirrored file that is missing from the stamp, absent from that commit, or of another version.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { filesUnder, hashOf, owned } from './verify-ui-mirror.mjs';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// The RHEA files a mirror of `commit` must contain, with their hashes. An uncommitted or "+dirty" mirror (local
// tests only) is compared with the working tree.
function sourceAt(commit, include, hostOwned) {
  const files = new Map();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    for (const path of include.flatMap(folder => filesUnder(web, folder))) if (!owned(path, hostOwned)) files.set(path, hashOf(join(web, path)));
    return files;
  }
  const git = (...args) => execFileSync('git', args, { cwd: web, maxBuffer: 1 << 28 });
  try { git('cat-file', '-e', commit + '^{commit}'); }
  catch { throw new Error('O commit ' + commit.slice(0, 7) + ' não está neste checkout da RHEA. Busque-o (git fetch) e audite de novo.'); }
  const prefix = git('rev-parse', '--show-prefix').toString().trim();
  const listed = git('ls-tree', '-r', '--full-name', '--name-only', commit, '--', ...include).toString().split('\n').filter(Boolean);
  for (const full of listed) {
    const path = full.slice(prefix.length);
    if (!owned(path, hostOwned)) files.set(path, sha(git('show', commit + ':' + full)));
  }
  return files;
}

export function auditHostMirror(host) {
  const stampPath = join(host, 'rhea-mirror.json');
  if (!existsSync(stampPath)) return ['rhea-mirror.json não existe no host.'];
  const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  const source = sourceAt(stamp.commit.replace(/\+dirty$/, ''), stamp.include, stamp.hostOwned);
  const problems = [];
  for (const [path, hash] of source) {
    if (!(path in stamp.files)) problems.push(path + ' existe na RHEA@' + stamp.commit.slice(0, 7) + ' e nunca foi espelhado.');
    else if (stamp.files[path] !== hash) problems.push(path + ' não corresponde à RHEA@' + stamp.commit.slice(0, 7) + '.');
  }
  for (const path of Object.keys(stamp.files)) {
    if (!source.has(path)) problems.push(path + ' não existe na RHEA@' + stamp.commit.slice(0, 7) + '.');
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = process.argv[2];
  if (!host) {
    console.error('Uso: node scripts/audit-host-mirror.mjs <pasta do app host>');
    process.exit(2);
  }
  let problems;
  try { problems = auditHostMirror(resolve(host)); }
  catch (error) { console.error(error.message); process.exit(1); }
  if (problems.length) {
    console.error('O selo do host não descreve a RHEA que ele nomeia:\n- ' + problems.join('\n- ') +
      '\nEspelhe de novo com node scripts/mirror-ui.mjs a partir de um checkout limpo.');
    process.exit(1);
  }
  console.log('O selo do host corresponde à RHEA que ele nomeia.');
}
