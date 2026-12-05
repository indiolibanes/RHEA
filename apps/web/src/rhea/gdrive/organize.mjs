import { artistId, artworkId, artistFolder, isPixivImage, planImages } from '../pixiv.mjs';
import { allValues, putValue } from './store.mjs';

const folderType = 'application/vnd.google-apps.folder';
const spacing = 1100;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// Every page of a folder, newest page last. Bounded so a huge folder cannot run forever.
async function everything(client, query, signal, limit = 1500) {
  const found = [];
  let page = '';
  do {
    signal.throwIfAborted();
    const listing = await client.list({ ...query, page }, signal);
    found.push(...listing.files);
    page = listing.next || '';
  } while (page && found.length < limit);
  return found;
}

// Artists already filed beside the images: artwork id → artist ids, and artist id → folder names ("Nome (ID)").
async function indexArtists(client, folder, wanted, signal, onStep) {
  const folders = (await everything(client, { folder, kind: 'folder' }, signal)).filter(item => item.mimeType === folderType && artistId(item.name));
  const names = new Map();
  const index = new Map();
  for (const item of folders) names.set(artistId(item.name), [...(names.get(artistId(item.name)) ?? []), item.name]);
  for (const [position, item] of folders.slice(0, 80).entries()) {
    onStep('Lendo pastas de artistas… ' + (position + 1) + '/' + Math.min(folders.length, 80));
    for (const child of await everything(client, { folder: item.id, kind: 'image' }, signal, 600)) {
      const work = artworkId(child.name);
      if (!work || !wanted.has(work)) continue;
      index.set(work, new Set([...(index.get(work) ?? []), artistId(item.name)]));
    }
  }
  return { index, names };
}

// The plan for one folder: what is ready, what waits for Pixiv, and what stays where it is. Nothing moves here.
export async function planArtists(client, folder, { signal, onStep }) {
  onStep('Lendo as imagens da pasta…');
  const files = (await everything(client, { folder, kind: 'image' }, signal)).filter(file => isPixivImage(file.name));
  const works = new Set(files.map(file => artworkId(file.name)).filter(Boolean));
  const { index, names } = await indexArtists(client, folder, works, signal, onStep);

  // Authorship confirmed earlier in this browser is reused before asking Pixiv again.
  const remote = new Map();
  for (const row of await allValues('authors')) if (works.has(row.work) && !index.has(row.work)) remote.set(row.work, { id: row.artist, name: row.name });
  const unavailable = new Set();
  let paused = null;
  const pending = [...works].filter(work => !index.has(work) && !remote.has(work)).sort((a, b) => b.length - a.length || (a < b ? 1 : -1));
  let last = 0;
  for (const [position, work] of pending.entries()) {
    if (remote.has(work)) continue;
    signal.throwIfAborted();
    await pause(Math.max(0, last + spacing - Date.now()));
    last = Date.now();
    onStep('Consultando o Pixiv… ' + (position + 1) + '/' + pending.length);
    try {
      const found = await client.pixiv(work, pending.filter(id => !remote.has(id)).slice(0, 200), signal);
      if (!found.authors.length) unavailable.add(work);
      for (const author of found.authors) {
        remote.set(author.work, { id: author.artist, name: author.name });
        unavailable.delete(author.work);
        await putValue('authors', author.work, { work: author.work, artist: author.artist, name: author.name });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      paused = error.message;
      break;
    }
  }

  const rows = planImages(files, { index, remote, unavailable }).map(row => {
    if (row.state !== 'ready') return row;
    // An artist with two folders of the same id is not guessed.
    const local = names.get(row.artist) ?? [];
    if (local.length > 1) return { ...row, state: 'ambiguous' };
    const remoteAuthor = [...remote.values()].find(author => author.id === row.artist);
    const destination = local[0] ?? (remoteAuthor ? artistFolder(remoteAuthor.name, remoteAuthor.id) : null);
    return destination ? { ...row, destination } : { ...row, state: 'pending' };
  });
  return { rows, paused, scanned: files.length };
}

export const stateLabels = {
  ready: 'Pronta para mover', pending: 'Aguardando o Pixiv', unavailable: 'Obra indisponível no Pixiv',
  ambiguous: 'Mais de um artista', 'no-id': 'Sem ID do Pixiv',
};

// Up to twenty images per request, as the server allows. Returns the server's verdict per image.
export async function applyPlan(client, folder, rows, { signal, onStep }) {
  const ready = rows.filter(row => row.state === 'ready' && row.destination);
  const outcome = { moved: 0, already: 0, skipped: [], retry: false };
  for (let start = 0; start < ready.length && !outcome.retry; start += 20) {
    signal.throwIfAborted();
    const batch = ready.slice(start, start + 20);
    onStep('Movendo ' + Math.min(start + batch.length, ready.length) + ' de ' + ready.length + '…');
    const { changes } = await client.organize(folder, batch.map(row => ({
      id: row.file.id, version: row.file.version, name: row.file.name, destination: row.destination,
    })));
    for (const change of changes) {
      if (change.state === 'moved') outcome.moved++;
      else if (change.state === 'already_moved') outcome.already++;
      else if (change.state === 'retry') outcome.retry = true;
      else outcome.skipped.push(change);
    }
  }
  return outcome;
}
