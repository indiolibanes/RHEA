import { duplicateGroups } from '../image-catalog.mjs';
import { fingerprintDistance, imageFingerprint } from '../image-fingerprint.mjs';
import { describeFingerprint, reviewDuplicates } from '../image-review.mjs';
import { shaftFingerprints, shaftFolderName } from '../iris/shaft-index.mjs';

const sources = [shaftFolderName, 'Danbooru'];
const folderType = 'application/vnd.google-apps.folder';
const maxImages = 20_000;
const maxPages = 2_000;
const visual = file => file.preview && file.mimeType !== 'image/gif';
const dimensions = file => file.width && file.height;
const pixels = file => dimensions(file) ? file.width * file.height : 0;
const isPng = file => file.mimeType === 'image/png';
const crossSource = files => new Set(files.map(file => file.source)).size === sources.length;

async function* paged(client, query, scan) {
  const seen = new Set();
  let page = '';
  do {
    scan.signal.throwIfAborted();
    if (seen.has(page) || ++scan.pages > maxPages) {
      throw new Error('A listagem do Drive ficou incompleta. Nenhum arquivo foi alterado.');
    }
    seen.add(page);
    const result = await client.list({ ...query, page }, scan.signal);
    yield result.files;
    page = result.next;
  } while (page);
}

async function findSource(client, source, scan) {
  const matches = new Map();
  for await (const files of paged(client, { search: source, kind: 'folder' }, scan)) {
    for (const file of files) {
      if (file.mimeType === folderType && file.name.trim().toLowerCase() === source.toLowerCase()) matches.set(file.id, file);
    }
  }
  if (matches.size > 1) throw new Error('Há mais de uma pasta chamada ' + source + '. Deixe um único resultado com esse nome no Drive.');
  return [...matches.values()][0];
}

async function listImages(client, roots, scan, onStep) {
  const queue = roots.map((root, index) => ({ ...root, source: sources[index], path: root.name }));
  const folders = new Map();
  const images = new Map();
  for (const folder of queue) {
    if (folders.has(folder.id)) {
      if (folders.get(folder.id) === folder.source) continue;
      throw new Error('As pastas Shaft e Danbooru precisam ter árvores separadas.');
    }
    folders.set(folder.id, folder.source);
    onStep('Lendo ' + folder.path + ' · ' + images.size + ' imagens encontradas…');
    for await (const files of paged(client, { folder: folder.id }, scan)) {
      for (const file of files) {
        if (file.parent !== folder.id) continue;
        if (file.mimeType === folderType) {
          queue.push({ ...file, source: folder.source, path: folder.path + '/' + file.name });
        } else if (file.image && !images.has(file.id)) {
          if (images.size >= maxImages) throw new Error('A coleção passou de 20.000 imagens. Nenhum arquivo foi alterado.');
          images.set(file.id, { ...file, source: folder.source, path: folder.path });
        }
      }
    }
  }
  return [...images.values()];
}

function bestCopy(files, exact) {
  const ranked = [...files].sort((a, b) => {
    if (!exact) {
      if (pixels(a) !== pixels(b)) return pixels(b) - pixels(a);
      if (isPng(a) !== isPng(b)) return Number(isPng(b)) - Number(isPng(a));
    }
    if (Boolean(a.starred) !== Boolean(b.starred)) return Number(Boolean(b.starred)) - Number(Boolean(a.starred));
    if (a.source !== b.source) return a.source === shaftFolderName ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  const [keeper, runnerUp] = ranked;
  const reason = exact ? 'Mesmo conteúdo (MD5 e tamanho)'
    : pixels(keeper) > pixels(runnerUp) ? 'Maior resolução'
      : isPng(keeper) && !isPng(runnerUp) ? 'PNG na mesma resolução'
        : 'Qualidade equivalente pelos dados do Drive';
  return { keeper, copies: ranked.slice(1), exact, reason };
}

function groupCopies(images) {
  const groups = duplicateGroups(images);
  const copies = new Map();
  for (const image of images) {
    const key = groups.get(image.id) ?? image.id;
    if (!copies.has(key)) copies.set(key, []);
    copies.get(key).push(image);
  }
  return [...copies.values()];
}

function planGroups(groups, samples) {
  const representatives = groups.map(group => bestCopy(group, true).keeper);
  const matches = reviewDuplicates(representatives, samples);
  const related = new Map();
  groups.forEach((group, index) => {
    const { id } = representatives[index];
    const key = matches.get(id)?.anchor ?? id;
    if (!related.has(key)) related.set(key, []);
    related.get(key).push(group);
  });

  const rows = [];
  for (const relatedGroups of related.values()) {
    const files = relatedGroups.flat();
    if (!crossSource(files)) continue;
    if (relatedGroups.length > 1 && files.every(dimensions)) {
      const row = bestCopy(files, false);
      const keeper = samples.get(row.keeper.id);
      if (keeper && relatedGroups.every(group => {
        if (group.includes(row.keeper)) return true;
        const sample = samples.get(bestCopy(group, true).keeper.id);
        return sample && fingerprintDistance(keeper, sample, 0.075) <= 0.023;
      })) {
        rows.push(row);
        continue;
      }
    }
    for (const exact of relatedGroups.filter(crossSource)) rows.push(bestCopy(exact, true));
  }
  return rows.sort((a, b) => Number(b.exact) - Number(a.exact) || a.keeper.name.localeCompare(b.keeper.name));
}

export async function scanIllustrationDuplicates(client, { signal, onStep, fingerprint = imageFingerprint, cached = shaftFingerprints }) {
  const scan = { signal, pages: 0 };
  onStep('Localizando Shaft e Danbooru…');
  const roots = [];
  for (const source of sources) {
    const root = await findSource(client, source, scan);
    if (!root) return { missing: source, rows: [], total: 0, skipped: 0 };
    roots.push(root);
  }
  const images = await listImages(client, roots, scan, onStep);
  const groups = groupCopies(images);
  const representatives = groups.map(group => bestCopy(group, true).keeper);
  if (!crossSource(images)) return { rows: [], total: images.length, empty: sources.find(source => !images.some(file => file.source === source)) };

  const queue = representatives.filter(visual);
  const samples = await cached(queue);
  let skipped = representatives.length - queue.length;
  for (const [index, file] of queue.entries()) {
    signal.throwIfAborted();
    onStep('Comparando imagens · ' + (index + 1) + ' de ' + queue.length + '…');
    if (samples.has(file.id)) continue;
    try {
      samples.set(file.id, describeFingerprint(await fingerprint(await client.image(file.id, false, signal))));
    } catch (error) {
      signal.throwIfAborted();
      if ([0, 401, 429, 503].includes(error.status)) throw error;
      skipped++;
    }
  }
  return { rows: planGroups(groups, samples), total: images.length, skipped };
}

function unchanged(now, before) {
  return before.version && now.version === before.version && now.parent === before.parent &&
    now.image && !now.trashed && now.id === before.id;
}

export async function trashIllustrationDuplicates(client, rows, { signal, onStep, onResult }) {
  const total = rows.reduce((sum, row) => sum + row.copies.length, 0);
  let done = 0;
  for (const { keeper, copies } of rows) {
    for (const copy of copies) {
      signal.throwIfAborted();
      onStep('Verificando cópias · ' + (++done) + ' de ' + total + '…');
      try {
        const current = await client.info(copy.id);
        if (current.trashed) continue;
        const retained = await client.info(keeper.id);
        signal.throwIfAborted();
        if (!unchanged(retained, keeper) || !unchanged(current, copy) || !current.can?.trash) {
          throw new Error('Os arquivos ou as permissões mudaram desde a prévia.');
        }
        onResult({ file: await client.trash(copy) });
      } catch (error) {
        signal.throwIfAborted();
        onResult({ file: copy, error });
        if ([0, 401, 429, 503].includes(error.status)) return;
      }
    }
  }
}
