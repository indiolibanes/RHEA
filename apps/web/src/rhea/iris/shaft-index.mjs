// The Shaft index, kept in this browser: one entry per image of the owner's Shaft folder (any depth), with its labels
// (name, embedded metadata, Pixiv tags) and visual features. Updates are incremental: only new or changed files are read.
import { host } from '../host.mjs';
import { artworkId } from '../pixiv.mjs';
import { driveClient } from '../gdrive/api.mjs';
import { fingerprintBitmap, fingerprintDistance } from '../image-fingerprint.mjs';
import { colorProfile, matchShaft, shaftLabels } from './shaft-match.mjs';
import { embeddedKeywords, embeddedTitle } from './metadata.mjs';

export const shaftFolderName = 'Shaft';
const maxEntries = 6000;
const profileEdge = 64;

function database() {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(host.storage + '-iris-shaft', 1);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore('entries', { keyPath: 'id' });
      opening.result.createObjectStore('meta');
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
}

async function transact(store, mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = action(transaction.objectStore(store));
    transaction.oncomplete = () => { db.close(); resolve(request?.result); };
    transaction.onabort = transaction.onerror = () => { db.close(); reject(transaction.error); };
  });
}

const allEntries = () => transact('entries', 'readonly', store => store.getAll());
const putEntry = entry => transact('entries', 'readwrite', store => store.put(entry));
const removeEntries = ids => transact('entries', 'readwrite', store => { for (const id of ids) store.delete(id); return null; });
const readMeta = () => transact('meta', 'readonly', store => store.get('state'));
const writeMeta = value => transact('meta', 'readwrite', store => store.put(value, 'state'));
export const clearShaft = () => Promise.all([transact('entries', 'readwrite', store => store.clear()),
  transact('meta', 'readwrite', store => store.clear())]);

// Visual features of one image: the MobileNet embedding, a colour profile of the central area and a fingerprint.
export async function imageFeatures(blob, embed) {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = profileEdge;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    // The central 80% holds the figure; margins are usually background.
    const left = bitmap.width * 0.1, top = bitmap.height * 0.1;
    context.drawImage(bitmap, left, top, bitmap.width * 0.8, bitmap.height * 0.8, 0, 0, profileEdge, profileEdge);
    const color = colorProfile(context.getImageData(0, 0, profileEdge, profileEdge).data);
    const fingerprint = fingerprintBitmap(bitmap);
    const vector = embed ? await embed(blob) : null;
    return { color, fingerprint, vector };
  } finally {
    bitmap.close();
  }
}

let embedder;
const loadEmbedder = () => embedder ??= import('../image-catalog-embedding.mjs').then(module => module.visualEmbedder())
  .catch(error => { embedder = undefined; throw error; });

export async function shaftStatus() {
  const [entries, meta] = await Promise.all([allEntries().catch(() => []), readMeta().catch(() => null)]);
  return { total: entries.length, labelled: entries.filter(entry => entry.labels?.length).length,
    pending: entries.filter(entry => entry.pixiv === 'pending').length, updatedAt: meta?.updatedAt ?? null, folder: meta?.folder ?? null };
}

async function findFolder(client, signal) {
  const found = await client.list({ search: shaftFolderName, kind: 'folder' }, signal);
  const exact = (found.files ?? []).filter(file => file.name.trim().toLowerCase() === shaftFolderName.toLowerCase());
  if (!exact.length) throw new Error('A pasta Shaft não foi encontrada no Drive conectado.');
  return exact.find(file => !file.shared) ?? exact[0];
}

async function walk(client, folder, signal, onFolder) {
  const images = [];
  const queue = [{ id: folder.id, name: folder.name }];
  const seen = new Set();
  while (queue.length && images.length < maxEntries) {
    const current = queue.shift();
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    onFolder?.(current.name, images.length);
    let page = '';
    do {
      signal?.throwIfAborted();
      const listing = await client.list({ folder: current.id, ...(page && { page }) }, signal);
      for (const file of listing.files ?? []) {
        if (file.mimeType === 'application/vnd.google-apps.folder') queue.push({ id: file.id, name: file.name });
        else if (file.image && file.preview) images.push({ ...file, parentName: current.name });
      }
      page = listing.next ?? '';
    } while (page && images.length < maxEntries);
  }
  return images.slice(0, maxEntries);
}

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// Reads the Shaft folder and indexes what is new or changed. onProgress({ phase, done, total, folder }).
export async function updateShaft({ signal, onProgress = () => {} } = {}) {
  const client = driveClient();
  const session = await client.session();
  if (!session.configured) throw new Error('O acesso completo ao Drive não está configurado nesta RHEA.');
  if (!session.connected) throw Object.assign(new Error('Autorize o Drive completo em Meu Drive para a Íris ler a pasta Shaft.'), { code: 'connect' });
  const folder = await findFolder(client, signal);
  const files = await walk(client, folder, signal, (name, found) => onProgress({ phase: 'list', folder: name, done: found }));
  const known = new Map((await allEntries()).map(entry => [entry.id, entry]));
  const present = new Set(files.map(file => file.id));
  await removeEntries([...known.keys()].filter(id => !present.has(id)));
  const embed = await loadEmbedder();
  let pixivPaused = false;
  let lastPixiv = 0;
  const todo = files.filter(file => {
    const entry = known.get(file.id);
    return !entry || entry.version !== file.version || entry.pixiv === 'pending';
  });
  for (const [index, file] of todo.entries()) {
    signal?.throwIfAborted();
    onProgress({ phase: 'index', done: index, total: todo.length });
    const previous = known.get(file.id);
    let entry = previous?.version === file.version ? previous : null;
    try {
      if (!entry) {
        const blob = await client.image(file.id, true, signal);
        const features = await imageFeatures(blob, embed);
        const [title, keywords] = await Promise.all([embeddedTitle(blob).catch(() => ''), embeddedKeywords(blob).catch(() => [])]);
        entry = { id: file.id, version: file.version, name: file.name, folder: file.parentName, title, keywords, tags: [],
          vector: features.vector, color: features.color, fingerprint: features.fingerprint };
      }
      const work = artworkId(file.name);
      const ownLabels = shaftLabels(file.name, entry);
      // Pixiv is asked only when the file does not name itself, and never faster than once a second.
      if (work && !ownLabels.length && !pixivPaused) {
        const delay = lastPixiv + 1100 - Date.now();
        if (delay > 0) await wait(delay, signal);
        lastPixiv = Date.now();
        try {
          const result = await client.pixiv(work, [], signal);
          entry.tags = Array.isArray(result.tags) ? result.tags : [];
          entry.pixiv = 'done';
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          if (error.status === 429) pixivPaused = true;
          entry.pixiv = 'pending';
        }
      } else if (work && !ownLabels.length) entry.pixiv = 'pending';
      else entry.pixiv = 'done';
      entry.labels = shaftLabels(file.name, entry);
      await putEntry(entry);
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      // One unreadable file does not stop the index.
    }
  }
  await writeMeta({ updatedAt: Date.now(), folder: folder.name });
  onProgress({ phase: 'done', done: todo.length, total: todo.length, pixivPaused });
  return { ...await shaftStatus(), pixivPaused };
}

// The matcher for one operation: the index is read once and the model is loaded only if the index has entries.
export async function shaftMatcher() {
  const entries = (await allEntries().catch(() => [])).filter(entry => entry.labels?.length && entry.vector);
  if (!entries.length) return null;
  const embed = await loadEmbedder();
  return async blob => {
    const query = await imageFeatures(blob, embed);
    return matchShaft(query, entries, { exact: entry => fingerprintDistance(query.fingerprint, entry.fingerprint, 0.12) <= 0.03 });
  };
}
