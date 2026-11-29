#!/usr/bin/env node
// Copies the RHEA interface into a host app (the Private today, a portfolio subdomain later).
//
//   node scripts/mirror-ui.mjs <host app directory> [--allow-dirty]
//
// RHEA is the only place where the interface is edited. The host keeps its own files listed under
// hostOwned in ui-mirror.json (host.mjs with its API prefix and words, and its server modules).
// Files mirrored before and since removed from RHEA are deleted from the host. The host receives
// rhea-mirror.json (source commit and hashes) and scripts/verify-rhea-mirror.mjs, which its CI runs.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filesUnder, hashOf, owned } from './verify-ui-mirror.mjs';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const target = args.find(arg => !arg.startsWith('--'));
if (!target) {
  console.error('Uso: node scripts/mirror-ui.mjs <pasta do app host> [--allow-dirty]');
  process.exit(2);
}
const host = resolve(target);
if (host === web) {
  console.error('O destino não pode ser a própria RHEA.');
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(web, 'ui-mirror.json'), 'utf8'));
const git = (...command) => execFileSync('git', command, { cwd: web, encoding: 'utf8' }).trim();
let commit = 'uncommitted';
try {
  commit = git('rev-parse', 'HEAD');
  const dirty = git('status', '--porcelain', '--', ...manifest.include, 'ui-mirror.json');
  if (dirty && !args.includes('--allow-dirty')) {
    console.error('A RHEA tem mudanças não commitadas na interface. Faça o commit antes de espelhar:\n' + dirty);
    process.exit(1);
  }
  if (dirty) commit += '+dirty';
} catch {
  if (!args.includes('--allow-dirty')) {
    console.error('Não foi possível ler o commit da RHEA. Use --allow-dirty só para testes locais.');
    process.exit(1);
  }
}

const sources = manifest.include.flatMap(folder => filesUnder(web, folder)).filter(path => !owned(path, manifest.hostOwned));
const previous = existsSync(join(host, manifest.stamp)) ? JSON.parse(readFileSync(join(host, manifest.stamp), 'utf8')) : null;

const removed = [];
for (const path of Object.keys(previous?.files ?? {})) {
  if (!sources.includes(path) && !owned(path, manifest.hostOwned) && existsSync(join(host, path))) {
    rmSync(join(host, path));
    removed.push(path);
  }
}

const files = {};
let changed = 0;
for (const path of sources) {
  const from = join(web, path);
  const to = join(host, path);
  const hash = hashOf(from);
  if (!existsSync(to) || hashOf(to) !== hash) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    changed++;
  }
  files[path] = hash;
}

mkdirSync(join(host, dirname(manifest.verifier)), { recursive: true });
copyFileSync(join(web, 'scripts', 'verify-ui-mirror.mjs'), join(host, manifest.verifier));
writeFileSync(join(host, manifest.stamp), JSON.stringify({
  source: manifest.source, app: manifest.app, commit,
  note: 'Gerado por scripts/mirror-ui.mjs da RHEA. Não edite os arquivos listados aqui: altere na RHEA e espelhe de novo.',
  include: manifest.include, hostOwned: manifest.hostOwned, files,
}, null, 2) + '\n');

const missingHost = manifest.hostOwned.filter(path => /host(-site\.ts|\.mjs)$/.test(path) && !existsSync(join(host, path)));
console.log(sources.length + ' arquivos espelhados (' + changed + ' atualizados, ' + removed.length + ' removidos) de ' + manifest.source + '@' + commit.slice(0, 7) + '.');
if (missingHost.length) console.log('Crie no host: ' + missingHost.join(', ') + ' (copie os da RHEA e ajuste api, header, storage, os textos e rheaPages).');
