#!/usr/bin/env node
// Checks that a host keeps the RHEA interface exactly as mirrored. It is copied into each host as
// scripts/verify-rhea-mirror.mjs and runs from the host's app directory, without access to RHEA:
// every mirrored file must match the hash in rhea-mirror.json, and no other file may appear in the
// mirrored folders except the ones the host owns. Fix a difference in RHEA, then mirror again.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export function filesUnder(base, folder) {
  const start = join(base, folder);
  if (!existsSync(start)) return [];
  if (!statSync(start).isDirectory()) return [folder];
  const found = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__pycache__' || entry.name === '.DS_Store') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else found.push(relative(base, path).split(sep).join('/'));
    }
  };
  walk(start);
  return found.sort();
}

export const owned = (path, hostOwned) => hostOwned.some(item => item.endsWith('/') ? path.startsWith(item) : path === item);
export const hashOf = path => createHash('sha256').update(readFileSync(path)).digest('hex');

export function verifyMirror(base) {
  const problems = [];
  if (!existsSync(join(base, 'rhea-mirror.json'))) return ['rhea-mirror.json não existe: rode o espelhamento a partir da RHEA.'];
  const stamp = JSON.parse(readFileSync(join(base, 'rhea-mirror.json'), 'utf8'));
  for (const [path, hash] of Object.entries(stamp.files)) {
    const full = join(base, path);
    if (!existsSync(full)) problems.push('Falta ' + path + '.');
    else if (hashOf(full) !== hash) problems.push(path + ' foi alterado fora da RHEA.');
  }
  for (const folder of stamp.include) {
    for (const path of filesUnder(base, folder)) {
      if (!(path in stamp.files) && !owned(path, stamp.hostOwned)) problems.push(path + ' não veio da RHEA nem é do host.');
    }
  }
  for (const path of stamp.hostOwned.filter(item => !item.endsWith('/') && /host(-site\.ts|\.mjs)$/.test(item))) {
    if (!existsSync(join(base, path))) problems.push('O host precisa ter ' + path + '.');
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.');
  const stampPath = join(root, 'rhea-mirror.json');
  const problems = verifyMirror(root);
  if (problems.length) {
    console.error('Espelho da RHEA divergente (' + relative(process.cwd(), stampPath) + '):\n- ' + problems.join('\n- '));
    process.exit(1);
  }
  const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  console.log('Espelho da RHEA íntegro: ' + Object.keys(stamp.files).length + ' arquivos de ' + stamp.source + '@' + stamp.commit.slice(0, 7) + '.');
}
